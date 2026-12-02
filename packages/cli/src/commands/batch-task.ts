/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Task ledger for the agent-prepared Batch workflow. A task freezes the
// plan, per-item state, and every submit attempt on disk *before* money is
// spent, so a crash between upload and create (or a terminal closed while
// the provider works) never loses which remote objects exist and never
// resubmits blindly. Pure bookkeeping — no network, no model.
// エージェントが準備した Batch ワークフローのタスク台帳。
// 課金前に計画、項目ごとの状態、送信の各試行をディスクに固定する。
// アップロードと作成の間のクラッシュやプロバイダーの処理中に端末を閉じても、どのリモートオブジェクトが存在するかを見失わず、確認なしに再送しない。
// 台帳管理だけでネットワークやモデルは利用しない。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { isPidAlive } from '@qwen-code/qwen-code-core/utils/process-liveness.js';
import { stripTerminalControlSequences } from '@qwen-code/qwen-code-core/utils/terminalSafe.js';
import type { FrozenRequest } from './batch-docs.js';

export const BATCH_TASK_SCHEMA_VERSION = 1;

// custom_id is the only handle the provider returns, so item ids ride inside
// it (`<itemId>#<attempt>`); keep the charset to what safely survives every
// layer in between.
// 60 characters leaves room for `#<attempt>` within a 64-character custom_id.
// プロバイダーが返す識別手段は custom_id だけなので、<itemId>#<attempt> の形で項目 ID を入れる。
// すべての経路で安全に受け渡せる文字に限定し、64文字の custom_id に #<attempt> を収められるよう項目 ID を60文字までにする。
export const ITEM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/;

const planItemSchema = z
  .object({
    id: z
      .string()
      .regex(
        ITEM_ID_PATTERN,
        'item id must be 1-60 chars of [A-Za-z0-9_-] and start alphanumeric — it becomes part of the provider custom_id',
      ),
    source: z.string().min(1, 'item source path is required'),
    target: z.string().min(1, 'item target path is required'),
  })
  .strict();

export const batchPlanSchema = z
  .object({
    version: z.literal(1),
    name: z
      .string()
      .min(1)
      .max(80)
      .regex(
        /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
        'name must be slug-safe: letters, digits, dot, dash, underscore',
      ),
    kind: z.literal('document-transform'),
    completionWindow: z
      .string()
      .regex(/^\d+[hd]$/, 'completionWindow like "24h" or "7d"')
      .optional(),
    maxCostUsd: z.number().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    expectedOutputTokensPerItem: z.number().int().positive().optional(),
    enableThinking: z.boolean().optional(),
    shared: z
      .object({
        system: z.string().optional(),
        instructions: z
          .string()
          .min(1, 'shared.instructions carries the transform rules'),
      })
      .strict(),
    items: z.array(planItemSchema).min(1, 'plan has no items'),
  })
  .strict();

export type BatchPlan = z.infer<typeof batchPlanSchema>;

/**
 * Why a target may not be written, or undefined when it may. Checked before
 * anything is billed. Delivery happens hours after approval with nobody
 * watching, so a target must stay inside the project and outside every
 * hidden path — at any depth, since `.git/hooks`, `.github/workflows` and
 * `.qwen/settings.json` configure tools or run code in nested projects too.
 */
// 保存先に書けない理由を返し、書ける場合は undefined。
// 課金前に調べる。
// 配信は承認から数時間後に無人で行うため、保存先はプロジェクト内に限定し、どの深さでも隠しパスを除く。
// 入れ子のプロジェクトでも .git/hooks、.github/workflows、.qwen/settings.json などはツールを設定したりコードを実行したりするため。
export function targetProblem(target: string): string | undefined {
  const normalized = path.normalize(target);
  const segments = normalized.split(/[\\/]/);
  if (path.isAbsolute(target) || segments[0] === '..') {
    return 'is outside the project';
  }
  const hidden = segments.find(
    (segment) => segment.startsWith('.') && segment !== '.',
  );
  return hidden === undefined
    ? undefined
    : `is inside the hidden path ${hidden}, which is not allowed for batch delivery`;
}

export function validatePlan(raw: unknown, file: string): BatchPlan {
  const parsed = batchPlanSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`${file}: invalid batch plan:\n${issues}`);
  }
  const plan = parsed.data;
  const seenIds = new Set<string>();
  const targetOf = new Map<string, string>();
  for (const item of plan.items) {
    if (seenIds.has(item.id)) {
      throw new Error(`${file}: duplicate item id "${item.id}"`);
    }
    seenIds.add(item.id);
    // Delivery resolves targets with path.resolve, so aliases like
    // `out/./result.md` collapse onto one file; dedupe on the same footing.
    // 配信側は path.resolve で保存先を解決するため、out/./result.md のような別表記も同じファイルを指す。
    // 重複判定にも同じ基準を使う。
    const target = path.normalize(item.target);
    const first = targetOf.get(target);
    if (first !== undefined) {
      throw new Error(
        `${file}: items "${first}" and "${item.id}" both write "${target}"; targets must be unique`,
      );
    }
    targetOf.set(target, item.id);
    const problem = targetProblem(item.target);
    if (problem !== undefined) {
      throw new Error(
        `${file}: item "${item.id}" target "${item.target}" ${problem}`,
      );
    }
  }
  return plan;
}

export function loadPlanFile(file: string): BatchPlan {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(
      `${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return validatePlan(raw, file);
}

export type ItemState =
  | 'pending'
  | 'submitted'
  | 'delivered'
  | 'held'
  | 'failed';

export interface TaskItem {
  id: string;
  source: string;
  target: string;
  state: ItemState;
  /** sha256 of the source content frozen into the latest attempt. */
  // 直近の試行に固定した入力内容の SHA-256。
  sourceSha256?: string;
  /** sha256 of the delivered target content. */
  // 配信した保存先の内容の SHA-256。
  deliveredSha256?: string;
  lastError?: string;
  heldReason?: string;
  /** The attempt this item's current state belongs to. Result lines from
   * any other attempt are stale: replaying attempt 1's failure while
   * attempt 2 runs must not flip the item back to `failed` (and re-bill it
   * on the next retry). */
  // この項目の現在の状態が属する試行。
  // ほかの試行の結果は古い。
  // 試行2が動いている間に試行1の失敗を読み直しても、項目を failed に戻して次の再試行で二重に課金してはいけない。
  lastAttempt?: number;
  /** Last failure was truncation at the output limit; retrying needs a
   * larger limit, not the same request billed again. */
  // 前回は出力上限に達して途中で切れた。
  // 同じ要求でもう一度料金を払うのでなく、再試行には上限の引き上げが必要。
  truncated?: boolean;
  /** Held because the source changed since submission: `retry` resubmits
   * it against the new source. */
  // 送信後に元文書が変わったため保留。
  // retry では新しい元文書を使って再送する。
  sourceChanged?: boolean;
}

/** Where one upload+create cycle stands. `unknown` means the create request
 * was sent but its answer never arrived: the batch may exist and be billing,
 * and only a provider-side listing can tell. `uploaded` persisted by a
 * process that is gone means the same thing — it died with the create in
 * flight. */
// 1回のアップロードとバッチ作成の進み具合。
// unknown は作成要求を送ったが応答が届かなかった状態。
// バッチができて課金されている可能性があり、プロバイダーの一覧でのみ判断できる。
// 終了したプロセスが残した uploaded も、作成要求の途中で終了したため同じ意味を持つ。
export type SubmitState = 'intent' | 'uploaded' | 'created' | 'unknown';

/** Commands only run under the task lock, so an `uploaded` attempt seen on
 * load was left by a dead process and is exactly as ambiguous as `unknown`. */
// コマンドはタスクのロックを取得して実行するため、読み込み時に見つかった uploaded は終了したプロセスの残した試行で、成否は unknown と同じく不明。
export const isAmbiguous = (attempt: TaskAttempt) =>
  attempt.submitState === 'unknown' || attempt.submitState === 'uploaded';

export interface TaskAttempt {
  attempt: number;
  itemIds: string[];
  submitState: SubmitState;
  inputFileId?: string;
  /** sha256 of each item's source as this attempt submitted it. Recorded
   * when the upload lands; applied to the items only when the attempt
   * provably becomes a batch (markSubmitted) — an attempt that never does
   * (a lost or refused create) must not move the staleness baseline that
   * delivery compares against. */
  // この試行で送った各項目の入力内容の SHA-256。
  // アップロード完了時に記録し、markSubmitted で実際のバッチ作成を確認した時点でのみ項目へ反映する。
  // 作成応答の消失や拒否などでバッチを確認できない試行が、配信時に入力の変更を判断する基準を書き換えるのを防ぐ。
  sourceSha256?: Record<string, string>;
  batchId?: string;
  submittedAt?: string;
  error?: string;
  /** Local files once downloaded; presence means "parse from disk, never
   * re-download" so repeated collects cannot double-count usage either. */
  // ダウンロード後のローカルファイル。
  // ファイルがあれば再ダウンロードせずディスクから解析するので、回収を繰り返しても利用量を二重計上しない。
  outputPath?: string;
  errorPath?: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    requests: number;
    /** Result lines that carried no usage: the totals are a lower bound. */
    // 利用量が載っていなかった結果行。
    // この場合、合計値は下限を表す。
    missing?: number;
  };
  /** Output limit this attempt ran with when a retry raised it. */
  // 再試行で出力上限を引き上げたときに、この試行で使った上限。
  maxOutputTokens?: number;
  /** Terminal provider status and job-level errors, recorded at collect. */
  // 回収時に記録したプロバイダーの最終状態とジョブ全体のエラー。
  finalStatus?: string;
  jobErrors?: string[];
  /** Harvested: every item of the attempt reached its state from settled
   * results. Later collects only re-read the local files for delivery; this
   * alone decides whether the attempt still blocks retry, cancel and clean. */
  // 回収済みとは、確定した結果から試行の全項目の状態を反映したこと。
  // 以降の回収は配信用にローカルファイルを読み直すだけ。
  // この状態だけで、その試行が再試行、キャンセル、後始末をまだ妨げるか決まる。
  collected?: boolean;
  /** The remote input/output/error files are gone (deleted, or 404). A
   * manual collect retries cleanup until then; it never blocks anything. */
  // リモートの入力、出力、エラーファイルが削除済みか 404 であること。
  // 手動回収時にはそれまで後始末を再試行するが、他の操作は妨げない。
  remoteCleaned?: boolean;
  /** Remote files deliberately left for inspection: the provider's result
   * file could not be read even after a fresh download. */
  // 再ダウンロード後もプロバイダーの結果ファイルを読めなかったため、確認用にリモートファイルを意図的に残している。
  remoteKept?: boolean;
  /** A previous pass found the result files short and dropped them for a
   * fresh download; a second short harvest from fresh copies is final. */
  // 前回の回収で結果が欠けていたため、再ダウンロード用にローカルファイルを破棄した。
  // 新しく取得したものをもう一度回収しても不足すれば、その結果で確定する。
  harvestShort?: boolean;
}

export type TaskStatus =
  | 'prepared'
  | 'running'
  | 'submit-unknown'
  | 'partial'
  | 'done';

export interface BatchTask {
  schemaVersion: number;
  id: string;
  name: string;
  kind: 'document-transform';
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  projectRoot: string;
  model: string;
  completionWindow: string;
  plan: BatchPlan;
  /** The endpoint this task's batches live on. Credentials are never
   * stored — only a short hash, to notice a switched account. */
  // このタスクのバッチがあるエンドポイント。
  // 認証情報は保存せず、アカウントの切り替えを検出するための短いハッシュだけを保持する。
  endpoint?: { baseUrl: string; keyFingerprint: string };
  /** Realtime request parameters frozen at `run`; retries reuse them. */
  // run の時点で固定したリアルタイム経路の要求パラメーター。
  // 再試行でもその値を使う。
  request?: FrozenRequest;
  items: TaskItem[];
  attempts: TaskAttempt[];
}

export const customIdOf = (itemId: string, attempt: number) =>
  `${itemId}#${attempt}`;

export function parseCustomId(
  customId: string,
): { itemId: string; attempt: number } | undefined {
  const match = /^(.+)#(\d+)$/.exec(customId);
  if (!match) return undefined;
  return { itemId: match[1], attempt: Number(match[2]) };
}

/**
 * Where task records live: per user, outside every repository, so they
 * never reach a commit and `collect` finds a task from any directory. Each
 * task records its own project root.
 */
// タスク記録は利用者ごとに、すべてのリポジトリの外に置く。
// コミットに入らず、どのディレクトリからも collect がタスクを見つけられるようにする。
// 各タスクは自身のプロジェクトルートを記録する。
export function batchHomeDir(
  env: Record<string, string | undefined> = process.env,
): string {
  // An empty value (`QWEN_BATCH_HOME=` in an env file) means unset, not
  // "the current directory".
  // 環境ファイルの QWEN_BATCH_HOME= のような空の値は未設定として扱う。
  // 現在のディレクトリを指定する意味にはしない。
  const configured = env['QWEN_BATCH_HOME']?.trim();
  return configured
    ? path.resolve(configured)
    : path.join(Storage.getGlobalQwenDir(), 'batch');
}

/** Task records hold full copies of the sources and the generated outputs. */
// タスク記録には入力文書と生成結果の完全なコピーが含まれる。
export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

export class BatchTaskStore {
  constructor(private readonly homeDir: string) {}

  /** Records `list` has already reported unreadable, so a caller that
   * re-scans every minute says so once instead of on every pass. */
  // list が読み取り不能と報告した記録を控え、毎分走査する呼び出し元でも通知が一度で済むようにする。
  private readonly reportedUnreadable = new Set<string>();

  private dirOf(id: string): string {
    // The id becomes a directory name verbatim; refuse anything that could
    // walk out of the store, however it got into a task file.
    // ID はそのままディレクトリ名になる。
    // タスクファイルに入った経緯にかかわらず、ストア外を指し得るものは拒否する。
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
      throw new Error(`invalid task id "${id}"`);
    }
    return path.join(this.homeDir, 'tasks', id);
  }

  fileOf(id: string): string {
    return path.join(this.dirOf(id), 'task.json');
  }

  attemptDir(id: string, attempt: number): string {
    return path.join(
      this.dirOf(id),
      `attempt-${String(attempt).padStart(3, '0')}`,
    );
  }

  create(plan: BatchPlan, projectRoot: string, model: string): BatchTask {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    fs.mkdirSync(path.join(this.homeDir, 'tasks'), {
      recursive: true,
      mode: PRIVATE_DIR_MODE,
    });
    // Claim the id with an exclusive mkdir: two runs of one plan in the same
    // second must not share (and overwrite) one task record.
    // 排他的な mkdir で ID を確保する。
    // 同じ計画を同じ秒に2回実行しても、1つのタスク記録を共有し上書きしないようにする。
    let id = `${plan.name}-${stamp}`;
    for (let suffix = 2; ; suffix++) {
      try {
        fs.mkdirSync(this.dirOf(id), { mode: PRIVATE_DIR_MODE });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        id = `${plan.name}-${stamp}-${suffix}`;
      }
    }
    const now = new Date().toISOString();
    const task: BatchTask = {
      schemaVersion: BATCH_TASK_SCHEMA_VERSION,
      id,
      name: plan.name,
      kind: plan.kind,
      status: 'prepared',
      createdAt: now,
      updatedAt: now,
      projectRoot,
      model,
      completionWindow: plan.completionWindow ?? '24h',
      plan,
      items: plan.items.map((item) => ({ ...item, state: 'pending' })),
      attempts: [],
    };
    this.save(task);
    // QWEN_BATCH_HOME may point into a repository; keep it out of commits.
    // QWEN_BATCH_HOME がリポジトリ内を指す場合も、コミットに含めない。
    const ignore = path.join(this.homeDir, '.gitignore');
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
    return task;
  }

  /** Drop a task that never reached the provider (e.g. refused by the
   * budget gate) so it does not linger in `list`. */
  // 予算確認で拒否された場合など、プロバイダーまで届かなかったタスクを取り除き、list に残らないようにする。
  remove(id: string): void {
    fs.rmSync(this.dirOf(id), { recursive: true, force: true });
  }

  /**
   * Run `fn` holding the task's lock. Two concurrent `retry`s would both
   * submit (and bill) the same failed items; two `collect`s would race on
   * the same downloads.
   *
   * A stale lock is taken over only when its release is certain: written on
   * this host by a pid that no longer exists. A reused pid can only make us
   * refuse wrongly (safe, and the message says how to clear it); a lock from
   * another host — a shared home directory — is never taken over, because
   * its process cannot be checked from here.
   */
  // タスクのロックを保持して fn を実行する。
  // retry が同時に走ると同じ失敗項目を二重に送信・課金し、collect が重なると同じダウンロードを奪い合う。
  // ロックを引き継ぐのは、このホストでロックを書いた PID が消え、解放されたと確信できるときだけ。
  // PID が再利用された場合は安全側に倒して誤って拒否するだけで、解除方法をメッセージで伝える。
  // 共有ホームなどの他ホストが書いたロックは、こちらからプロセスを確認できないため引き継がない。
  async withLock<T>(
    id: string,
    fn: () => Promise<T>,
    options: { waitMs?: number } = {},
  ): Promise<T> {
    const lock = path.join(this.dirOf(id), 'lock');
    if (!fs.existsSync(path.dirname(lock))) {
      throw new Error(`no batch task "${id}" under ${this.homeDir}`);
    }
    const host = os.hostname();
    // Unique per acquisition, so release can tell our lock from a successor's.
    // 取得のたびに一意な値を使い、解放時に自分のロックと後任のロックを見分ける。
    const token = `${process.pid}\n${host}\n${crypto.randomUUID()}\n`;
    const deadline = Date.now() + (options.waitMs ?? 0);
    const recovery = `${lock}.recover`;
    let tookOver = false;
    for (;;) {
      try {
        fs.writeFileSync(lock, token, { flag: 'wx' });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const content = readLock(lock);
      if (content === undefined) continue; // released in between; try again（その間に解放されたので再試行する。）
      const [pidText, holderHost] = content
        .split('\n')
        .map((part) => part.trim());
      const pid = Number(pidText);
      // An empty or unparseable lock is one being written right now (the
      // file exists before its content does): treat it as held. Only a
      // well-formed lock from this host whose pid is gone is stale.
      // ファイルの作成から内容が書かれるまでの間は、ロックが空だったり解析できなかったりする。
      // この状態は保持中として扱う。
      // 古いと判定できるのは、このホストが書いた有効な形式のロックで、PID が消えた場合だけ。
      const wellFormed = /^\d+$/.test(pidText ?? '') && pid > 0;
      const elsewhere = Boolean(holderHost) && holderHost !== host;
      if (!tookOver && wellFormed && !elsewhere && !isPidAlive(pid)) {
        let recoveryFd: number | undefined;
        try {
          recoveryFd = fs.openSync(recovery, 'wx');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        if (recoveryFd !== undefined) {
          tookOver = true;
          try {
            // Serialize stale removers and re-read under that guard: a
            // successor may have acquired the lock since our first read.
            // 古いロックを削除する処理は直列化し、その保護の下で読み直す。
            // 最初の読み取りの後、別の保持者がロックを取得した可能性がある。
            if (readLock(lock) === content) fs.rmSync(lock);
          } finally {
            fs.closeSync(recoveryFd);
            fs.rmSync(recovery, { force: true });
          }
          continue;
        }
      }
      if (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        continue;
      }
      const who = wellFormed
        ? ` (pid ${pid}${elsewhere ? ` on ${holderHost}` : ''})`
        : '';
      throw new Error(
        `task "${id}" is in use by another \`qwen batch\` process${who}. ` +
          `An open qwen session collects batch tasks automatically and holds the lock only briefly — try again in a few seconds. ` +
          `If no such process is running, delete ${lock} and ${recovery}, then retry.`,
      );
    }
    try {
      return await fn();
    } finally {
      // Never remove a lock someone else took over after a stale check.
      // 古さを確認してから別のプロセスが引き継いだロックは削除しない。
      try {
        if (readLock(lock) === token) fs.rmSync(lock, { force: true });
      } catch {
        // A lock left by this process is taken over as stale once it exits.
        // このプロセスが残したロックは、プロセス終了後に古いロックとして引き継がれる。
      }
    }
  }

  load(id: string): BatchTask {
    const file = this.fileOf(id);
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      throw new Error(
        `cannot load task "${id}" from ${file}: ` +
          (error instanceof Error ? error.message : String(error)),
      );
    }
    const task = raw as BatchTask;
    if (task.schemaVersion !== BATCH_TASK_SCHEMA_VERSION) {
      throw new Error(
        `task "${id}" uses schema version ${String(task.schemaVersion)}, ` +
          `this build understands ${BATCH_TASK_SCHEMA_VERSION}; not touching it`,
      );
    }
    // The version stamp is all a hand-edited or half-written record is
    // guaranteed to carry, and every caller dereferences these four with no
    // guard of its own: list() sorts on createdAt, refreshTaskStatus maps
    // items, and the collector's isOpen filters on attempts. Reject here so
    // such a record reaches list()'s unreadable path — named once, with the
    // rest of the store still listed — instead of throwing out of a caller
    // that has no per-record guard at all.
    // 手編集や書き込み途中の記録で存在を保証できるのは版番号だけだが、呼び出し側はいずれもこの4項目を追加確認せずに参照する。
    // list() は createdAt で並べ替え、refreshTaskStatus は items を走査し、回収側の isOpen は attempts を絞り込む。
    // レコード単位の保護のない呼び出し元で例外を出すより先にここで拒否し、list() でその記録だけを一度報告して残りを一覧表示する。
    const required: ReadonlyArray<readonly [string, boolean]> = [
      ['id', typeof task.id === 'string'],
      ['createdAt', typeof task.createdAt === 'string'],
      ['items', Array.isArray(task.items)],
      ['attempts', Array.isArray(task.attempts)],
    ];
    const missing = required.find(([, present]) => !present)?.[0];
    if (missing) {
      throw new Error(
        `cannot load task "${id}" from ${file}: record is missing ${missing}`,
      );
    }
    return task;
  }

  /** Atomic write: a reader must never meet half a JSON document. */
  // 読み手に書きかけの JSON が見えないよう、書き込みを不可分にする。
  save(task: BatchTask): void {
    const file = this.fileOf(task.id);
    fs.mkdirSync(path.dirname(file), {
      recursive: true,
      mode: PRIVATE_DIR_MODE,
    });
    task.updatedAt = new Date().toISOString();
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(task, null, 2) + '\n', {
      mode: PRIVATE_FILE_MODE,
    });
    renameWithRetry(tmp, file);
  }

  /**
   * Every readable task, newest first. With `cache`, a task file whose mtime
   * and size are unchanged is not re-read — the session's auto-collector
   * scans every minute, and most records are long settled.
   *
   * A record this build cannot read is skipped rather than allowed to hide
   * the rest, and named through `onUnreadable` — once per id, with the slot
   * freed as soon as that id reads again: it can hold a paid batch, so it must
   * stay discoverable instead of vanishing. A directory holding no task.json
   * is a normal store shape rather than an unreadable record, and is passed
   * over silently.
   */
  // 読み取れる全タスクを新しい順に返す。
  // cache があれば更新時刻とサイズが変わらないファイルは読み直さない。
  // セッションの自動回収は毎分走査するが、ほとんどの記録はすでに確定しているため。
  // 読めない記録は他の記録を隠さずに飛ばし、課金済みバッチを見失わないよう onUnreadable で ID ごとに一度報告する。
  // 再び読めれば報告済みの扱いを解除する。
  // task.json のないディレクトリは通常の状態なので静かに読み飛ばす。
  list(
    cache?: Map<string, { stamp: string; task: BatchTask }>,
    onUnreadable?: (detail: string) => void,
  ): BatchTask[] {
    const root = path.join(this.homeDir, 'tasks');
    if (!fs.existsSync(root)) return [];
    const tasks: BatchTask[] = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        if (!cache) {
          tasks.push(this.load(entry.name));
        } else {
          const stat = fs.statSync(this.fileOf(entry.name));
          const stamp = `${stat.mtimeMs}:${stat.size}`;
          let hit = cache.get(entry.name);
          if (hit?.stamp !== stamp) {
            hit = { stamp, task: this.load(entry.name) };
            cache.set(entry.name, hit);
          }
          tasks.push(hit.task);
        }
        // It reads again, so free the slot: a later failure on this id is a
        // new fact and deserves its one report.
        // 再び読み取れたので報告済みの扱いを解除する。
        // 同じ ID が後で改めて失敗したら、新しい事象として一度知らせる。
        this.reportedUnreadable.delete(entry.name);
      } catch (error) {
        // A task another version cannot read must not hide the rest.
        // バージョンの違いで読めないタスクがあっても、他のタスクは表示できるようにする。
        if (!onUnreadable || this.reportedUnreadable.has(entry.name)) continue;
        // A directory holding no task.json is not a record this build failed
        // to read: create() mkdirs before save() renames and remove() rms
        // recursively, so a live store really does contain these. Reporting
        // one would warn on a normal store shape. Spelled out rather than
        // going through fileOf(), which validates the id and so would throw
        // from inside this catch.
        // task.json のないディレクトリは読み取り失敗ではない。
        // create() は save() が名前を変更する前にディレクトリを作り、remove() は再帰的に削除するため、通常のストアにも存在し、警告は不要。
        // fileOf() は ID を検証し、この catch の中でも例外を出し得るので、ここでは直接書いている。
        if (!fs.existsSync(path.join(root, entry.name, 'task.json'))) continue;
        this.reportedUnreadable.add(entry.name);
        // entry.name is readdirSync output and the load error quotes it a
        // second time, so strip the whole detail: it is echoed verbatim to the
        // terminal and to the collector's debug log.
        // entry.name は readdirSync が返した名前で、読み取りエラーにも再び引用される。
        // 詳細は端末と回収処理のデバッグログへそのまま表示するため、危険な制御文字は詳細全体から取り除く。
        onUnreadable(
          stripTerminalControlSequences(
            `${entry.name}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
        );
      }
    }
    return tasks.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}

/** Roll up item states into the task-level status. */
// 項目ごとの状態を集計してタスク全体の状態を求める。
export function refreshTaskStatus(task: BatchTask): void {
  const states = task.items.map((item) => item.state);
  if (states.every((state) => state === 'delivered')) {
    task.status = 'done';
    return;
  }
  const last = task.attempts[task.attempts.length - 1];
  // An ambiguous latest attempt outranks partial progress: its create may
  // exist and be billing, so the list must say reconcile-first rather than
  // "some items failed".
  // 最新の試行の成否が不明なら、途中までの進捗よりそちらを優先する。
  // バッチが作成済みで課金中の可能性があるので、一覧には単に「一部の項目が失敗」と出さず、先に照合するよう示す。
  if (last && isAmbiguous(last)) {
    task.status = 'submit-unknown';
    return;
  }
  if (
    task.attempts.length > 0 &&
    states.some((state) => state !== 'pending' && state !== 'submitted')
  ) {
    task.status = 'partial';
    return;
  }
  if (last?.submitState === 'created') {
    task.status = 'running';
  }
}

// undefined only when no lock exists; a lock that exists but cannot be read
// is reported as unparseable content, i.e. held — never a tight retry loop.
// undefined はロックが存在しない場合だけ。
// 存在しても読めなければ解析不能、つまり保持中として扱い、短い間隔で再試行を繰り返さない。
function readLock(lock: string): string | undefined {
  try {
    return fs.readFileSync(lock, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : '';
  }
}

// Windows refuses to replace a file another process has open (the session's
// auto-collector reads task files every minute); a moment later it works.
// Windows では他のプロセスがファイルを開いていると置き換えを拒否する。
// セッションの自動回収は毎分タスクファイルを読むので、その直後にやり直せば成功することがある。
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 4 || (code !== 'EPERM' && code !== 'EBUSY')) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}
