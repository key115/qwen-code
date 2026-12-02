/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Orchestration for the agent-prepared Batch workflow (`qwen batch
// run|collect|list|retry|cancel`). The agent owns understanding the
// task and writing a small plan file; everything here is deterministic:
// assemble requests, persist intent before money moves, submit, later
// collect, validate, deliver, and account for every attempt. No model calls
// live in this file, and none of the usage seen here enters the interactive
// session's realtime cache statistics — the two price models stay separate.
// エージェントが準備した Batch ワークフロー（qwen batch の run、collect、list、retry、cancel）を取りまとめる。
// タスクの理解と小さな計画ファイルの作成はエージェントが担う。
// ここでは要求の構築、課金前の意図の記録、送信、後からの回収、検証、配信、各試行の利用量の集計を決まった手順で行う。
// このファイルからモデルは呼び出さず、Batch とリアルタイムでは料金体系が違うため、ここで集計する利用量は対話セッションのリアルタイムのキャッシュ統計に含めない。

// 【補足】このファイルの役割: `qwen batch` サブコマンド群の業務ロジック本体。
// - 呼び出し元: packages/cli/src/commands/batch.ts（yargs のコマンド定義）が runPlan / collectTask / retryTask /
//   cancelTask / cleanTask / listTasks / checkReadiness を呼ぶ。batch-auto-collect.ts も collectTask を使う。
// - 依存: batch-client.ts（HTTP）、batch-task.ts（タスク記録＝台帳 task.json とロック）、batch-docs.ts（要求の組み立て・結果の検証と配信）。
// - 試行（attempt）の送信状態 submitState の遷移: intent（送信予定を記録）→ uploaded（入力ファイルをアップロード済み）→
//   created（バッチ作成成功）。作成の成否が不明なら unknown。uploaded / unknown は「成否不明（ambiguous）」として扱い、
//   collect が provider のバッチ一覧と照合（reconcile）するまで retry / cancel を拒否する。
// - 設計の核心: お金が動く操作（アップロード・作成）の前後で必ず台帳を保存し、クラッシュしても二重課金や結果の喪失が起きないようにする。
import fs from 'node:fs';
import path from 'node:path';
import {
  isQwenFamilyWireModel,
  isTieredEffortWireModel,
} from '@qwen-code/qwen-code-core/core/modalityDefaults.js';
import {
  SETTLED_STATUSES,
  MAX_REQUESTS_PER_FILE,
  MAX_FILE_BYTES,
  MAX_LINE_BYTES,
  assertValidWindow,
  uploadBatchJsonl,
  createBatchJob,
  getBatchJob,
  cancelBatchJob,
  listBatchJobs,
  downloadRemoteFile,
  deleteRemoteFile,
  batchRequest,
} from './batch-client.js';
import type { BatchApiError } from './batch-client.js';
import type { BatchEndpoint, BatchJob } from './batch.js';
import {
  loadPlanFile,
  BatchTaskStore,
  batchHomeDir,
  refreshTaskStatus,
  parseCustomId,
  isAmbiguous,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
} from './batch-task.js';
import type {
  BatchPlan,
  BatchTask,
  TaskAttempt,
  TaskItem,
} from './batch-task.js';
import {
  assembleRequests,
  parseOutputJsonl,
  classifyResult,
  deliverResult,
  sha256,
  freezeRequest,
  setThinking,
  describeThinking,
  outputBudgetKey,
} from './batch-docs.js';
import type { DeliveryOutcome } from './batch-docs.js';

// Batch bills successful requests at half the realtime list price and does
// not hit the context cache. Monetary estimates exist only when the operator
// supplies unit prices — a hardcoded table would go stale against the
// provider's pricing page.
// Batch が課金するのは成功した要求で、単価はリアルタイムの定価の半額。
// コンテキストキャッシュは使わない。
// 価格表の埋め込みはプロバイダーの公表値が変わると古くなるため、金額を試算するのは運用者が単価を指定した場合だけ。
const BATCH_PRICE_FACTOR = 0.5;
const ENV_PRICE_INPUT = 'QWEN_BATCH_INPUT_PRICE_PER_1M_USD';
const ENV_PRICE_OUTPUT = 'QWEN_BATCH_OUTPUT_PRICE_PER_1M_USD';

// 【補足】Batch API 呼び出しを抽象化したインターフェース。本番は liveApi（batch-client.ts の関数群）を使い、
// テストでは WorkflowDeps.api に偽実装を渡して HTTP なしで動作を検証できる（依存性注入）。
export interface WorkflowApi {
  uploadJsonl(
    ep: BatchEndpoint,
    jsonl: string,
    filename: string,
  ): Promise<{ id: string }>;
  createBatch(
    ep: BatchEndpoint,
    inputFileId: string,
    completionWindow: string,
  ): Promise<BatchJob>;
  getBatch(ep: BatchEndpoint, id: string): Promise<BatchJob>;
  listBatches(ep: BatchEndpoint): Promise<BatchJob[]>;
  downloadFile(
    ep: BatchEndpoint,
    fileId: string,
    target: string,
  ): Promise<void>;
  deleteFile(ep: BatchEndpoint, fileId: string): Promise<void>;
  cancelBatch(ep: BatchEndpoint, id: string): Promise<BatchJob>;
  /** Cheapest authenticated call that proves the Batch route exists. */
  // Batch ルートの存在を確認できる、認証付きで最も低コストの呼び出し。
  probe(ep: BatchEndpoint): Promise<void>;
}

const liveApi: WorkflowApi = {
  uploadJsonl: uploadBatchJsonl,
  createBatch: createBatchJob,
  getBatch: getBatchJob,
  listBatches: listBatchJobs,
  downloadFile: downloadRemoteFile,
  deleteFile: deleteRemoteFile,
  cancelBatch: cancelBatchJob,
  probe: async (ep) => {
    await batchRequest(ep, '/batches?limit=1');
  },
};

// 【補足】各処理に渡す依存一式。out は標準出力相当、err は標準エラー相当のコールバック。
// sleep / api / lockWaitMs は任意。lockWaitMs は本番でも batch.ts が LOCK_WAIT_MS を渡す。
// 【推測】sleep / api は主にテストで時間待ちや API を差し替えるために使う（省略時は realSleep / liveApi）。
export interface WorkflowDeps {
  ep: BatchEndpoint;
  /** Project root for `run`: sources/targets resolve against it. Task
   * records live under the user's qwen home (QWEN_BATCH_HOME overrides). */
  // run のプロジェクトルート。
  // 入力と保存先をこの場所を基準に解決する。
  // タスク記録は利用者の qwen ホーム配下に置き、QWEN_BATCH_HOME で上書きできる。
  cwd: string;
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  err: (line: string) => void;
  api?: WorkflowApi;
  sleep?: (ms: number) => Promise<void>;
  /** How long a command waits for a task lock held by another process
   * (typically a session's auto-collector) before giving up. */
  // 他のプロセス（通常はセッションの自動回収）が保持するタスクのロックを、コマンドがあきらめるまで待つ時間。
  lockWaitMs?: number;
}

const realSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// 【補足】環境変数から 100 万トークンあたりの単価（USD）を読む。未設定・空文字なら undefined（金額見積もりなし）、
// 数値でない・0 以下なら設定ミスとして例外にする。
const unitPrice = (
  env: Record<string, string | undefined>,
  name: string,
): number | undefined => {
  const raw = env[name];
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number, got "${raw}"`);
  }
  return value;
};

interface AttemptAssembly {
  jsonl: string;
  inputTokens: number;
  /** Rough forecast of output tokens, excluding thinking. */
  // 思考分を除いた出力トークン数の概算。
  outputTokens: number;
  /** The most output the requests can bill — each request's output cap
   * plus its thinking bound — or undefined when some request has no
   * finite bound. What `maxCostUsd` is enforced against. */
  // 各要求の出力上限とその思考分の上限を合計した、課金されうる最大出力量。
  // いずれかが有限の上限を持たない場合は undefined。
  // maxCostUsd の検証に使う。
  boundOutputTokens: number | undefined;
  /** Some request may think, and thinking is not in `outputTokens`. */
  // 思考を行う可能性がある要求を含み、その思考トークンは outputTokens に入っていない。
  thinkingExcluded: boolean;
  /** Per-item source hashes; applied to the task only when the attempt
   * provably becomes a batch (see TaskAttempt.sourceSha256). */
  // 項目ごとの入力のハッシュ。
  // 試行がバッチになったと確定したときだけタスクに設定する（TaskAttempt.sourceSha256 参照）。
  sources: Record<string, string>;
}

// 【補足】1 回の試行分のリクエストを組み立て、JSONL 文字列とトークン見積もりを返す。
// batch-docs.ts の assembleRequests() で各行を作った後、ここで provider の上限（件数・1 行のバイト数・ファイル全体のバイト数）を
// 検証し、出力トークンの予測値と「最悪ケースの上限（boundOutputTokens）」を合計する。
// 1 件でも上限が有限でない要求があると boundOutputTokens は undefined になり、maxCostUsd の検証ができなくなる。
function assembleAttempt(
  task: BatchTask,
  attemptNumber: number,
  itemIds: string[],
  maxOutputTokens?: number,
): AttemptAssembly {
  const wanted = new Set(itemIds);
  const items = task.items.filter((item) => wanted.has(item.id));
  // Output estimate per item: the plan's figure, else the input size, never
  // above the output limit the requests carry (thinking is not included).
  // 項目ごとの出力予測には計画の値を使い、なければ入力の大きさを使う。
  // 要求の出力上限を超えず、思考トークンは含まない。
  const limit = outputLimitOf(task, maxOutputTokens);
  // Provider limits are checked as early as they can be: the count before
  // any source is read, the size while the file is built.
  // プロバイダーの上限を可能な限り早く確かめる。
  // 件数は入力ファイルを読む前に、サイズはファイルを組み立てながら検証する。
  if (items.length > MAX_REQUESTS_PER_FILE) {
    throw new Error(
      `${items.length} items exceed the provider's ${MAX_REQUESTS_PER_FILE}-request per-file limit; split the plan.`,
    );
  }
  const assembled = assembleRequests(
    maxOutputTokens === undefined
      ? task.plan
      : { ...task.plan, maxOutputTokens },
    items,
    attemptNumber,
    task.projectRoot,
    task.model,
    task.request,
  );
  let jsonl = '';
  let fileBytes = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let boundOutputTokens: number | undefined = 0;
  let thinkingExcluded = false;
  const sources: Record<string, string> = {};
  for (const request of assembled) {
    const encoded = JSON.stringify(request.line) + '\n';
    const bytes = Buffer.byteLength(encoded);
    if (bytes > MAX_LINE_BYTES) {
      throw new Error(
        `item "${request.itemId}": assembled request is ${bytes} bytes, over the ` +
          `provider's ${MAX_LINE_BYTES}-byte line limit; split the document.`,
      );
    }
    fileBytes += bytes;
    if (fileBytes > MAX_FILE_BYTES) {
      throw new Error(
        `assembled input is over the provider's ${MAX_FILE_BYTES}-byte per-file limit; split the plan.`,
      );
    }
    jsonl += encoded;
    inputTokens += request.inputTokens;
    const expected =
      task.plan.expectedOutputTokensPerItem ?? request.inputTokens;
    outputTokens += limit === undefined ? expected : Math.min(expected, limit);
    // The bound is read off the request exactly as it will be sent. On
    // DashScope the output cap does not cover reasoning, so a request that
    // may think is bounded only by a thinking_budget, which the tiered
    // family does not honour.
    // 上限は実際に送る要求から読み取る。
    // DashScope の出力上限には推論分が入らないため、思考する可能性がある要求では thinking_budget でしか思考の上限を決められない。
    // 段階指定のモデル系列はこの設定に従わない。
    const body = request.line['body'] as Record<string, unknown>;
    const cap = body[outputBudgetKey(body)];
    const thinkingOff =
      body['enable_thinking'] === false || body['reasoning_effort'] === 'none';
    const budget = body['thinking_budget'];
    const thinkingBound = thinkingOff
      ? 0
      : typeof budget === 'number' && !isTieredEffortWireModel(task.model)
        ? budget
        : undefined;
    if (!thinkingOff) thinkingExcluded = true;
    boundOutputTokens =
      boundOutputTokens !== undefined &&
      typeof cap === 'number' &&
      thinkingBound !== undefined
        ? boundOutputTokens + cap + thinkingBound
        : undefined;
    sources[request.itemId] = request.sourceSha256;
  }
  return {
    jsonl,
    inputTokens,
    outputTokens,
    boundOutputTokens,
    thinkingExcluded,
    sources,
  };
}

// 【補足】見積もりを人が読む 1 行の文章にする。単価が両方設定されていれば金額（予測と最悪ケース）も計算する。
// 金額 = (入力トークン × 入力単価 + 出力トークン × 出力単価) / 1,000,000 × 0.5（Batch 割引）。
function costLine(
  assembly: AttemptAssembly,
  env: Record<string, string | undefined>,
): { text: string; costUsd?: number; boundCostUsd?: number } {
  const inputPrice = unitPrice(env, ENV_PRICE_INPUT);
  const outputPrice = unitPrice(env, ENV_PRICE_OUTPUT);
  const tokens =
    `~${assembly.inputTokens.toLocaleString()} in / ~${assembly.outputTokens.toLocaleString()} out tokens (rough estimate` +
    `${assembly.thinkingExcluded ? '; excludes thinking tokens, which can be several times the output' : ''})`;
  if (inputPrice === undefined || outputPrice === undefined) {
    return {
      text:
        `${tokens}; set ${ENV_PRICE_INPUT} and ${ENV_PRICE_OUTPUT} ` +
        `for a monetary estimate (Batch bills successful requests at 50% of realtime list)`,
    };
  }
  const price = (outputTokens: number) =>
    ((assembly.inputTokens * inputPrice + outputTokens * outputPrice) /
      1_000_000) *
    BATCH_PRICE_FACTOR;
  const costUsd = price(assembly.outputTokens);
  const boundCostUsd =
    assembly.boundOutputTokens === undefined
      ? undefined
      : price(assembly.boundOutputTokens);
  return {
    text:
      `${tokens}; estimated Batch cost ≈ $${costUsd.toFixed(4)}` +
      (boundCostUsd === undefined
        ? ''
        : `, worst case ≤ $${boundCostUsd.toFixed(4)} at the request caps`) +
      ` (estimate only — the provider bill is authoritative; excludes the preparation spent in this session)`,
    costUsd,
    boundCostUsd,
  };
}

/**
 * `maxCostUsd` is a promise that the submitted batch cannot cost more, so it
 * is enforced against the worst case at the request caps, never against the
 * rough forecast — which leaves out thinking and can be exceeded several
 * times over.
 */
// maxCostUsd は送信されたバッチの料金がその金額に収まるという約束なので、各要求の上限いっぱいまで使った場合で判定する。
// 思考分を含まず実際の量が何倍にもなりうる概算では判定しない。
function enforceBudget(
  plan: BatchPlan,
  cost: { costUsd?: number; boundCostUsd?: number },
): void {
  if (plan.maxCostUsd === undefined) return;
  if (cost.costUsd === undefined) {
    throw new Error(
      `plan sets maxCostUsd=$${plan.maxCostUsd} but no unit prices are configured ` +
        `(${ENV_PRICE_INPUT}, ${ENV_PRICE_OUTPUT}); the budget cannot be enforced, refusing to submit.`,
    );
  }
  if (cost.boundCostUsd === undefined) {
    throw new Error(
      `plan sets maxCostUsd=$${plan.maxCostUsd}, but the requests have no finite output bound to enforce it against; refusing to submit. ` +
        `Set maxOutputTokens, and either turn thinking off (enableThinking: false) or set a thinking_budget ` +
        `(not honoured by the tiered qwen3.8-max family) — or remove maxCostUsd.`,
    );
  }
  if (cost.boundCostUsd > plan.maxCostUsd) {
    throw new Error(
      `worst-case Batch cost $${cost.boundCostUsd.toFixed(4)} at the request caps exceeds the plan's ` +
        `maxCostUsd=$${plan.maxCostUsd} (rough estimate $${cost.costUsd.toFixed(4)}); refusing to submit. ` +
        `Lower maxOutputTokens, or adjust the plan or its budget.`,
    );
  }
}

// 【補足】項目の最新の試行がこの試行か（lastAttempt 未設定なら所有とみなす）。古い試行の結果で新しい状態を上書きしないための判定。
const ownedBy = (item: TaskItem, attempt: TaskAttempt) =>
  (item.lastAttempt ?? attempt.attempt) === attempt.attempt;

// 【補足】タスク作成時の接続先を記録する。API キーそのものは保存せず、SHA-256 の先頭 12 桁（指紋）だけを残す。
const endpointOf = (ep: BatchEndpoint) => ({
  baseUrl: ep.baseUrl,
  // Enough to notice a different key; not enough to recover or use one.
  // 別のキーを識別するのに十分だが、元のキーを復元したり使用したりすることはできない長さ。
  keyFingerprint: sha256(ep.apiKey).slice(0, 12),
});

/**
 * A batch is only visible to the account and region that created it. With
 * settings switched since `run`, every query would hit the wrong account —
 * reporting the batch missing, or reconciling against the wrong list.
 */
// バッチを参照できるのは作成元のアカウントとリージョンだけ。
// run 以降に設定が切り替わっていると、別のアカウントに問い合わせてバッチが見つからないと報告したり、誤った一覧で照合したりする。
function assertSameEndpoint(task: BatchTask, ep: BatchEndpoint): void {
  if (!task.endpoint) return;
  const current = endpointOf(ep);
  if (current.baseUrl !== task.endpoint.baseUrl) {
    throw new Error(
      `task ${task.id} was submitted to ${task.endpoint.baseUrl}, but the current settings point at ${current.baseUrl}. ` +
        `Switch back to that endpoint; its batches are not visible from another region or provider.`,
    );
  }
  if (current.keyFingerprint !== task.endpoint.keyFingerprint) {
    throw new Error(
      `task ${task.id} was submitted with a different API key than the one configured now. ` +
        `Switch back to that key; its batches are not visible from another account.`,
    );
  }
}

/** The attempt now owns these items: only its result lines count. */
// 各項目はこの試行に属するため、この試行の結果行だけを反映する。
function markSubmitted(task: BatchTask, attempt: TaskAttempt): void {
  const ids = new Set(attempt.itemIds);
  for (const item of task.items) {
    if (ids.has(item.id)) {
      item.state = 'submitted';
      item.lastAttempt = attempt.attempt;
      item.lastError = undefined;
      item.heldReason = undefined;
      item.truncated = undefined;
      item.sourceChanged = undefined;
      // The staleness baseline moves only now that the attempt provably
      // became a batch.
      // 試行がバッチになったことをここで確認できたので、入力の変更を判断する基準もこの時点で更新する。
      const hash = attempt.sourceSha256?.[item.id];
      if (hash !== undefined) item.sourceSha256 = hash;
    }
  }
}

/** The output limit requests carry, given an attempt's own override. */
// 試行ごとの上書きを反映して要求に付ける出力上限。
function outputLimitOf(
  task: BatchTask,
  attemptLimit: number | undefined,
): number | undefined {
  const frozen = task.request?.params[outputBudgetKey(task.request?.params)];
  return (
    attemptLimit ??
    task.plan.maxOutputTokens ??
    (typeof frozen === 'number' ? frozen : undefined)
  );
}

/**
 * The upload→create dance with intent persisted between every step. The
 * ledger must always be able to answer "which remote objects might exist?"
 * without guessing, because the wrong answer costs money twice. `attempt`
 * must already live in `task.attempts` — a crash between upload and create
 * otherwise loses the only record of the uploaded input file.
 */
// アップロードから作成までの各段階の間で意図を記録する。
// 誤った判断で二重に課金されるため、どのリモートオブジェクトが存在しうるかを台帳だけで判断できるようにする。
// アップロード後、作成前にクラッシュしても入力ファイルの唯一の記録を失わないよう、attempt はあらかじめ task.attempts に入れておく。
// 【補足】送信処理の手順と、各段階で台帳に保存する状態:
//   1. submitState='intent' を保存 → 入力 JSONL をローカルの試行ディレクトリにも保存。
//   2. ファイルをアップロード → inputFileId を記録し 'uploaded' を保存。
//   3. バッチ作成 → 成功なら batchId を記録し 'created'。
//   4. 作成が 4xx（408 以外）なら確実な拒否: アップロード済みファイルを消し、項目を failed にして例外。
//   5. それ以外（5xx・切断・ID なし）なら成否不明: 'unknown' を保存し、collect での照合を促す例外。
async function submitAttempt(
  deps: WorkflowDeps,
  task: BatchTask,
  attempt: TaskAttempt,
  store: BatchTaskStore,
  preassembled?: AttemptAssembly,
): Promise<void> {
  const api = deps.api ?? liveApi;
  attempt.submitState = 'intent';
  store.save(task);

  const attemptDir = store.attemptDir(task.id, attempt.attempt);
  const assembly =
    preassembled ??
    assembleAttempt(
      task,
      attempt.attempt,
      attempt.itemIds,
      attempt.maxOutputTokens,
    );
  fs.mkdirSync(attemptDir, { recursive: true, mode: PRIVATE_DIR_MODE });
  fs.writeFileSync(path.join(attemptDir, 'input.jsonl'), assembly.jsonl, {
    mode: PRIVATE_FILE_MODE,
  });

  const uploaded = await api.uploadJsonl(
    deps.ep,
    assembly.jsonl,
    `${task.id}-attempt-${attempt.attempt}.jsonl`,
  );
  attempt.inputFileId = uploaded.id;
  attempt.sourceSha256 = assembly.sources;
  attempt.submitState = 'uploaded';
  store.save(task);

  try {
    const job = await api.createBatch(
      deps.ep,
      uploaded.id,
      task.completionWindow,
    );
    // An accepted create whose body names no batch (a proxy page, a dialect
    // difference) is as ambiguous as a lost answer: reconcile, never guess.
    // 作成を受理した応答の本文にバッチの識別子がない場合（プロキシのページや形式の違いなど）も応答消失と同じく成否が不明なので、推測せず照合する。
    if (typeof job?.id !== 'string' || !job.id) {
      throw new Error('the create response carried no batch id');
    }
    attempt.batchId = job.id;
    attempt.submitState = 'created';
    attempt.submittedAt = new Date().toISOString();
    markSubmitted(task, attempt);
    refreshTaskStatus(task);
    store.save(task);
    deps.out(`batch job: ${job.id}`);
  } catch (error) {
    const status = (error as BatchApiError | undefined)?.status;
    // 408 is a timeout, not a refusal: the create may still have landed.
    // 408 は時間切れを表す。
    // 拒否が確定したわけではなく、作成要求がすでに届いた可能性がある。
    if (
      typeof status === 'number' &&
      status >= 400 &&
      status < 500 &&
      status !== 408
    ) {
      // Definite refusal: no job exists. The orphaned input file is deleted
      // best-effort and the attempt can be retried safely.
      // 明確な拒否であればジョブは存在しない。
      // 参照元のない入力ファイルは可能な範囲で削除し、試行は安全にやり直せる。
      await api.deleteFile(deps.ep, uploaded.id).catch(() => undefined);
      attempt.submitState = 'intent';
      attempt.inputFileId = undefined;
      attempt.sourceSha256 = undefined;
      attempt.error = `create refused by provider: ${error instanceof Error ? error.message : String(error)}`;
      for (const item of task.items) {
        if (attempt.itemIds.includes(item.id)) {
          item.state = 'failed';
          item.lastError = attempt.error;
        }
      }
      refreshTaskStatus(task);
      store.save(task);
      throw new Error(attempt.error);
    }
    // Ambiguous: the create may have succeeded without its answer reaching
    // us. Record everything known and stop — `collect` reconciles against
    // the provider's list; nothing resubmits on its own.
    // 成否は不明。
    // 応答が届かずに作成だけ成功した可能性があるので、分かっていることをすべて記録して停止する。
    // collect がプロバイダーの一覧と照合し、自動で再送することはない。
    attempt.submitState = 'unknown';
    attempt.error = `create did not complete cleanly: ${error instanceof Error ? error.message : String(error)}`;
    refreshTaskStatus(task);
    store.save(task);
    // A failure, not a submission: the caller (often the agent) must stop
    // and reconcile, not report success.
    // 送信成功として扱わず、失敗とする。
    // エージェントなど呼び出し側は処理を止めて照合する必要がある。
    throw new Error(
      `task ${task.id}: the create request did not complete cleanly, so the batch may exist and be billing. ` +
        `Run \`qwen batch collect ${task.id}\` to reconcile before doing anything else.`,
    );
  }
}

/**
 * Plans live in the project (the agent writes them with its normal file
 * tools) under `.qwen/batch/plans/`; they are working files, not source.
 */
// 計画はエージェントが通常のファイル操作でプロジェクトの .qwen/batch/plans/ に書く。
// 作業用のファイルで、ソースではない。
// 【補足】計画ファイルが .qwen/batch/ 配下にあり、そこに .gitignore がまだなければ `*` だけの .gitignore を作り、Git の管理対象から外す。
function keepPlansOutOfGit(cwd: string, planPath: string): void {
  const plansHome = path.join(cwd, '.qwen', 'batch');
  if (!planPath.startsWith(plansHome + path.sep)) return;
  const ignore = path.join(plansHome, '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
}

export interface RunOptions {
  /** Assemble and report without uploading; prints the snapshot digest. */
  // アップロードせずに要求を組み立てて内容を報告し、スナップショットのダイジェストを出力する。
  dryRun?: boolean;
  /** Submit only if the assembled batch still matches this digest. */
  // 組み立てたバッチがこのダイジェストに一致する場合だけ送信する。
  expect?: string;
}

/**
 * What the user approves when they approve a paid submission: everything the
 * provider will bill for — each request line (sources, instructions, model,
 * frozen parameters), the completion window and the account it runs on —
 * and every file the results will be written to.
 */
// 有料送信で利用者が承認する対象には、プロバイダーが課金する全内容（入力、指示、モデル、固定したパラメーターを含むすべての要求行、完了期限、実行アカウント）と、結果を書き込む各ファイルが含まれる。
// 【補足】承認対象の内容をまとめて SHA-256 にかけ、先頭 16 桁をダイジェストにする。
// `--dry-run` で表示した値を `--expect` に渡すと、その後に内容が変わっていれば送信を拒否できる（承認と送信の一致を保証）。
const snapshotDigest = (task: BatchTask, assembly: AttemptAssembly) =>
  sha256(
    [
      task.completionWindow,
      task.endpoint?.baseUrl,
      task.endpoint?.keyFingerprint,
      ...task.items.map((item) => `${item.id}\t${item.target}`),
      assembly.jsonl,
    ].join('\n'),
  ).slice(0, 16);

/** Where results will be written, by directory, for the preview. */
// プレビューで示す結果の書き込み先を、ディレクトリごとにまとめる。
function describeTargets(task: BatchTask): string {
  const perDir = new Map<string, number>();
  for (const item of task.items) {
    const dir = path.dirname(item.target);
    perDir.set(dir, (perDir.get(dir) ?? 0) + 1);
  }
  const dirs = [...perDir].map(([dir, n]) => `${dir}/ (${n})`);
  return (
    `writes new files to: ${dirs.slice(0, 5).join(', ')}` +
    (dirs.length > 5 ? ` and ${dirs.length - 5} more director(ies)` : '')
  );
}

// 【補足】`qwen batch run <plan> [--dry-run] [--expect <digest>]` の本体。手順:
//   1. 計画ファイルを読み検証 → タスク記録を作成し、生成設定を固定（freezeRequest）、接続先を記録。
//   2. 最初の試行（attempt 1）を組み立て、見積もり・予算チェック・ダイジェスト照合を行う（失敗したらタスク記録を消す）。
//   3. dry-run なら見積もりとダイジェストを表示して終了（何もアップロードしない）。
//   4. そうでなければタスクのロックを取って submitAttempt() で送信する。
export async function runPlan(
  deps: WorkflowDeps,
  planFile: string,
  options: RunOptions = {},
): Promise<void> {
  const planPath = path.resolve(deps.cwd, planFile);
  const plan = loadPlanFile(planPath);
  const window = plan.completionWindow ?? '24h';
  assertValidWindow(window);
  keepPlansOutOfGit(deps.cwd, planPath);
  const store = new BatchTaskStore(batchHomeDir(deps.env));
  const task = store.create(plan, deps.cwd, deps.ep.model);
  const request = freezeRequest(deps.ep.generationConfig, deps.ep.model);
  task.request = request;
  task.endpoint = endpointOf(deps.ep);

  const attemptNumber = 1;
  const attempt: TaskAttempt = {
    attempt: attemptNumber,
    itemIds: plan.items.map((item) => item.id),
    submitState: 'intent',
  };
  task.attempts.push(attempt);
  let assembly: AttemptAssembly;
  let cost: ReturnType<typeof costLine>;
  let digest: string;
  try {
    if (plan.enableThinking === false && request.thinkingMandatory) {
      throw new Error(
        `plan sets enableThinking=false but ${task.model} requires thinking; remove the field.`,
      );
    }
    // The switch is Qwen's wire field; other families use their own knobs.
    // この切り替えは Qwen の通信フィールド。
    // 他のモデル系列は独自の設定を使う。
    if (
      plan.enableThinking !== undefined &&
      !isQwenFamilyWireModel(task.model)
    ) {
      throw new Error(
        `plan sets enableThinking, which only applies to Qwen models; ${task.model} is not one. Remove the field.`,
      );
    }
    assembly = assembleAttempt(task, attemptNumber, attempt.itemIds);
    cost = costLine(assembly, deps.env);
    enforceBudget(plan, cost);
    digest = snapshotDigest(task, assembly);
    // An approval covers the batch that was previewed, not whatever the
    // plan file, its sources or the settings say by the time it runs.
    // 承認が対象にするのはプレビューに表示したバッチ。
    // 実行するまでに計画、入力、設定が変わった場合、その変更後の内容にまで承認は及ばない。
    if (options.expect !== undefined && options.expect !== digest) {
      throw new Error(
        `the batch changed since it was previewed (expected ${options.expect}, now ${digest}): ` +
          `the plan, a source file or the frozen settings differ. Nothing was submitted; preview again with --dry-run.`,
      );
    }
  } catch (error) {
    // Nothing reached the provider: leave no empty task behind in `list`.
    // プロバイダーに何も届いていないので、list に空のタスクを残さない。
    store.remove(task.id);
    throw error;
  }
  if (options.dryRun) {
    store.remove(task.id);
  } else {
    store.save(task);
  }

  deps.out(
    options.dryRun
      ? `preview: ${task.items.length} item(s), window ${task.completionWindow} — nothing uploaded, nothing billed`
      : `task ${task.id}: ${task.items.length} item(s), window ${task.completionWindow}`,
  );
  const effective = { ...request, params: { ...request.params } };
  if (plan.enableThinking !== undefined) {
    setThinking(effective.params, task.model, plan.enableThinking);
  }
  const limit = outputLimitOf(task, attempt.maxOutputTokens);
  deps.out(
    `model ${task.model}, ${describeThinking(effective)}, ` +
      `max output ${limit === undefined ? 'provider default' : `${limit} tokens`} ` +
      `(frozen from your current settings; retries reuse them)`,
  );
  for (const note of request.notes) {
    deps.err(`[batch] note: ${note}`);
  }
  deps.out(describeTargets(task));
  deps.out(cost.text);
  if (options.dryRun) {
    deps.out(
      `snapshot ${digest}; submit exactly this batch with: qwen batch run ${planFile} --expect ${digest}`,
    );
    return;
  }
  await store.withLock(
    task.id,
    () => submitAttempt(deps, task, attempt, store, assembly),
    { waitMs: deps.lockWaitMs },
  );
  deps.out(`collect later with: qwen batch collect ${task.id}`);
}

// 【補足】成否不明の試行を provider のバッチ一覧と照合する。入力ファイル ID が一致するバッチが
//   - ちょうど 1 件: その試行は作成済み（created）と確定し、batchId を記録して true を返す。
//   - 複数件: 推測せず、手動確認を促すメッセージを出す。
//   - 0 件: 作成は届かなかった可能性が高いが、自動で再送はせず手順だけ案内する。
async function reconcileUnknownAttempt(
  deps: WorkflowDeps,
  task: BatchTask,
  attempt: TaskAttempt,
  store: BatchTaskStore,
): Promise<boolean> {
  const api = deps.api ?? liveApi;
  if (attempt.inputFileId === undefined) {
    deps.err(
      `[batch] attempt ${attempt.attempt} is marked unknown but has no uploaded file id; nothing to reconcile.`,
    );
    return false;
  }
  const jobs = await api.listBatches(deps.ep);
  const candidates = jobs.filter(
    (job) => job.input_file_id === attempt.inputFileId,
  );
  if (candidates.length === 1) {
    attempt.batchId = candidates[0].id;
    attempt.submitState = 'created';
    attempt.error = undefined;
    markSubmitted(task, attempt);
    refreshTaskStatus(task);
    store.save(task);
    deps.out(
      `reconciled: attempt ${attempt.attempt} is batch ${attempt.batchId}`,
    );
    return true;
  }
  if (candidates.length > 1) {
    deps.err(
      `[batch] ${candidates.length} batches reference input file ${attempt.inputFileId}: ${candidates
        .map((job) => job.id)
        .join(
          ', ',
        )}. Not guessing — inspect them in the provider console and fix task.json by hand.`,
    );
  } else {
    deps.err(
      `[batch] no batch references input file ${attempt.inputFileId}. The create likely never landed; ` +
        `the provider's batch list is the source of truth. If you confirm none exists, ` +
        `edit task.json to set this attempt's submitState back to "intent", then run \`qwen batch retry ${task.id}\`.`,
    );
  }
  return false;
}

interface CollectOptions {
  wait?: boolean;
  timeoutSeconds?: number;
}

/** Undefined when the line carries no usable usage — never a silent zero. */
// 結果行に使える利用量が記載されていなければ undefined を返す。
// 黙ってゼロにはしない。
const usageOfBody = (
  body: unknown,
): { promptTokens: number; completionTokens: number } | undefined => {
  const usage = (body as { usage?: Record<string, unknown> } | undefined)
    ?.usage;
  const prompt = Number(usage?.['prompt_tokens']);
  const completion = Number(usage?.['completion_tokens']);
  if (!Number.isFinite(prompt) || !Number.isFinite(completion)) {
    return undefined;
  }
  return { promptTokens: prompt, completionTokens: completion };
};

/**
 * The provider's job-level errors, one line each. A batch rejected as a
 * whole (unsupported model, invalid file) has no per-line output, so these
 * are the only explanation of why every item failed.
 */
// プロバイダーが報告したジョブ全体のエラーを1件1行で示す。
// 非対応モデルや無効なファイルなどでバッチ全体が拒否されると個別の出力がなく、全項目が失敗した理由はこれらのエラーだけで分かる。
function jobErrorsOf(job: BatchJob): string[] {
  return (job.errors?.data ?? [])
    .slice(0, 5)
    .map((error) =>
      [
        error.code,
        error.message,
        typeof error.line === 'number' ? `(line ${error.line})` : undefined,
      ]
        .filter(Boolean)
        .join(' '),
    );
}

/** Poll until settled or the collect-wide `deadline` (epoch ms) passes —
 * one --timeout covers every open batch, not each of them in turn. */
// 確定するか、回収全体の deadline（エポックからのミリ秒）が来るまでポーリングする。
// --timeout は各バッチを順番に待つ時間ではなく、すべての未確定バッチを合わせた制限時間。
// 【補足】`collect --wait` 用のポーリング。待ち時間は 10 秒から倍々に増やし最大 60 秒（指数バックオフ）。
// 一時的なエラー（429, 5xx, 408, 切断）は警告して続行し、確実なクライアントエラーか期限切れなら例外にする。
async function waitForSettled(
  deps: WorkflowDeps,
  batchId: string,
  deadline: number,
): Promise<BatchJob> {
  const api = deps.api ?? liveApi;
  const sleep = deps.sleep ?? realSleep;
  let delay = 10_000;
  for (;;) {
    let job: BatchJob;
    try {
      job = await api.getBatch(deps.ep, batchId);
    } catch (error) {
      // Hours of polling will meet a 429/5xx or a dropped connection; only a
      // definite client error (bad key, unknown batch) ends the wait early.
      // 何時間もポーリングすれば 429、5xx、接続切断は起こりうる。
      // 早めに打ち切るのは無効なキーや未知のバッチなど、明確なクライアントエラーだけ。
      const status = (error as BatchApiError | undefined)?.status;
      const definite =
        typeof status === 'number' &&
        status >= 400 &&
        status < 500 &&
        status !== 408 &&
        status !== 429;
      if (definite || Date.now() >= deadline) throw error;
      deps.err(
        `[batch] warning: polling ${batchId} failed (${error instanceof Error ? error.message : String(error)}); retrying`,
      );
      await sleep(Math.min(delay, deadline - Date.now()));
      delay = Math.min(delay * 2, 60_000);
      continue;
    }
    if (SETTLED_STATUSES.has(job.status)) return job;
    if (Date.now() >= deadline) {
      throw new Error(
        `${batchId} is still ${job.status} after the --wait timeout; run collect again later.`,
      );
    }
    deps.out(`waiting: ${batchId} is ${job.status} …`);
    // Cap the nap at the remaining deadline: --timeout is a hard ceiling on
    // the whole collect, not a per-iteration suggestion.
    // 次に待つ時間は期限までの残りに収める。
    // --timeout はループ1回の目安ではなく回収全体の上限。
    await sleep(Math.min(delay, deadline - Date.now()));
    delay = Math.min(delay * 2, 60_000);
  }
}

/** What one collect changed, for callers that report it (auto-collect). */
// 自動回収など進捗を報告する呼び出し元向けに、今回の回収で変わった内容を示す。
export interface CollectSummary {
  taskId: string;
  /** Batches that settled and were collected by this call. */
  // 今回の呼び出しで確定し回収できたバッチ。
  settled: number;
  /** Items delivered by this call. */
  // 今回の呼び出しで配信できた項目。
  delivered: TaskItem[];
  /** Current held / failed items, and items still awaiting a batch. */
  // 現在保留または失敗になっている項目と、まだバッチを待っている項目。
  held: TaskItem[];
  failed: TaskItem[];
  awaiting: number;
  /** Job-level provider errors of the batches settled by this call. */
  // この呼び出しで確定したバッチに対して、プロバイダーが報告したジョブ全体のエラー。
  jobErrors: string[];
}

// 【補足】`qwen batch collect <task> [--wait] [--timeout]` の本体。--wait なら先にロックなしで確定まで待ち、
// その後タスクのロックを取って collectLocked() で実際の回収を行う。batch-auto-collect.ts からも呼ばれる。
export async function collectTask(
  deps: WorkflowDeps,
  taskId: string,
  options: CollectOptions = {},
): Promise<CollectSummary> {
  const store = new BatchTaskStore(batchHomeDir(deps.env));
  if (options.wait) {
    // Wait without the task lock: a batch can take hours, and cancel, retry
    // and the session's auto-collector must stay usable meanwhile.
    // バッチに数時間かかる場合もあるので、待機中はタスクのロックを保持しない。
    // キャンセル、再試行、セッションの自動回収をその間も使えるようにする。
    const task = store.load(taskId);
    assertSameEndpoint(task, deps.ep);
    const deadline =
      options.timeoutSeconds === undefined
        ? Infinity
        : Date.now() + options.timeoutSeconds * 1000;
    for (const attempt of task.attempts) {
      if (
        attempt.submitState === 'created' &&
        attempt.batchId &&
        !attempt.collected
      ) {
        await waitForSettled(deps, attempt.batchId, deadline);
      }
    }
  }
  return store.withLock(taskId, () => collectLocked(deps, store, taskId), {
    waitMs: deps.lockWaitMs,
  });
}

// 【補足】回収処理の全体像:
//   1. 成否不明の試行を照合（reconcileUnknownAttempt）。
//   2. 作成済みの各試行について collectAttempt(): ジョブ状態の取得 → 結果ファイル（output / error）のダウンロード →
//      各行を classifyResult で判定 → deliverResult でプロジェクト内のファイルに書き出す → 利用量を集計。
//   3. 結果が不完全なら一度だけ再ダウンロードを促し、それでも足りなければ欠けた項目を失敗にする。
//   4. 回収が終わったバッチのリモートファイル（入力・出力・エラー）を削除する。
//   5. 全体の集計を表示し、CollectSummary を返す（一部失敗時は summary を付けた例外）。
async function collectLocked(
  deps: WorkflowDeps,
  store: BatchTaskStore,
  taskId: string,
): Promise<CollectSummary> {
  const api = deps.api ?? liveApi;
  const task = store.load(taskId);
  assertSameEndpoint(task, deps.ep);
  const deliveredBefore = new Set(
    task.items
      .filter((item) => item.state === 'delivered')
      .map((item) => item.id),
  );
  let settledNow = 0;
  const settledErrors: string[] = [];
  const itemById = new Map(task.items.map((item) => [item.id, item]));

  for (const attempt of task.attempts) {
    if (isAmbiguous(attempt)) {
      await reconcileUnknownAttempt(deps, task, attempt, store);
    }
  }
  const openAttempts = task.attempts.filter(
    (attempt) => attempt.submitState === 'created' && attempt.batchId,
  );
  if (
    openAttempts.length === 0 &&
    task.items.every((i) => i.state === 'pending')
  ) {
    throw new Error(
      `task ${taskId} has no submitted batch; nothing to collect.`,
    );
  }

  // One batch failing to collect (a download error, a provider hiccup) must
  // not hide what the others delivered: collect each, report all, then fail.
  // ダウンロードのエラーやプロバイダーの一時的な不調で1つのバッチを回収できなくても、他のバッチが配信した結果まで隠さない。
  // すべて個別に回収してまとめて報告した後で失敗とする。
  const attemptFailures: string[] = [];
  // 【補足】1 試行分の回収。外側の task / store / itemById などをクロージャーで参照する。
  // 状態フラグの意味: collected（回収完了）、remoteCleaned（リモート削除完了）、remoteKept（調査用にリモートを残す）、
  // harvestShort（前回の回収で結果行が不足していた）、finalStatus（回収完了時のジョブ状態）。
  const collectAttempt = async (attempt: TaskAttempt): Promise<void> => {
    const batchId = attempt.batchId as string;
    // A collected attempt is fully local: re-reading it re-tries held
    // deliveries without asking the provider about a batch it may have
    // forgotten by now.
    // 回収済みの試行はローカルだけで扱える。
    // すでにプロバイダーが忘れた可能性もあるバッチについて問い合わせず、記録を読み直して保留中の配信をやり直す。
    let job: BatchJob | undefined;
    // finalStatus is recorded only once the harvest completes (with the
    // usage write below): an aborted pass must not make the pass that
    // finishes the harvest look like a re-harvest, and a later collect that
    // only retries remote cleanup must not re-announce the batch as newly
    // settled (auto-collect announces only the first).
    // finalStatus は回収完了時に、後の利用量の書き込みと合わせて記録する。
    // 途中で中断した回があっても完了した回を再回収と取り違えず、その後リモートの後始末だけをやり直す回では新規の確定として再通知しない。
    // 自動回収は初回だけを通知する。
    const firstHarvest = attempt.finalStatus === undefined;
    // A harvested attempt is asked about again only to finish remote
    // cleanup; its items are settled and are never re-derived from the job.
    // 回収済みの試行について再問い合わせするのは、リモートの後始末を終えるときだけ。
    // 項目の状態はすでに決まっており、ジョブから計算し直さない。
    const cleanupPending =
      attempt.collected === true &&
      attempt.remoteCleaned !== true &&
      attempt.remoteKept !== true;
    if (!attempt.collected || cleanupPending) {
      try {
        job = await api.getBatch(deps.ep, batchId);
      } catch (error) {
        if (cleanupPending && (error as BatchApiError).status === 404) {
          // The provider forgot the batch: there is nothing left to delete.
          // プロバイダーはこのバッチをすでに保持していない。
          // 削除するものは残っていない。
          attempt.remoteCleaned = true;
          store.save(task);
        } else {
          // The batch record is needed to retry remote cleanup, but the
          // local result files are enough to finish delivering — a provider
          // hiccup must not withhold what is already on disk. With no local
          // copies the batch cannot be collected at all: report it.
          // リモートの後始末を再試行するにはバッチの記録が必要だが、配信を完了するにはローカルの結果ファイルがあればよい。
          // プロバイダーの一時的な不調で、ディスクにある結果まで保留しない。
          // ローカルコピーもなければ回収できないため報告する。
          if (!attempt.outputPath && !attempt.errorPath) throw error;
          deps.err(
            `[batch] warning: cannot re-fetch ${batchId} (${error instanceof Error ? error.message : String(error)}); ` +
              `delivering from the local copies and retrying remote cleanup later.`,
          );
        }
      }
      if (!attempt.collected && job && !SETTLED_STATUSES.has(job.status)) {
        deps.out(
          `${batchId} is ${job.status} (${job.request_counts?.completed ?? 0}/${job.request_counts?.total ?? attempt.itemIds.length}); ` +
            `re-run \`qwen batch collect ${taskId}\` later or add --wait.`,
        );
        return;
      }
    }

    // Only an attempt that is not harvested yet learns anything from the
    // job; for a harvested one the job serves remote cleanup alone.
    // 未回収の試行だけがジョブから新しい状態を取得する。
    // 回収済みの場合、ジョブの情報はリモートの後始末だけに使う。
    const harvestJob = attempt.collected ? undefined : job;

    // Settled but its result file not published yet: collecting now would
    // fail every item as "no result line" and invite a paid retry of
    // requests that were already billed. For `completed`, a provider that
    // omits request_counts is treated as "results expected" (fail closed); a
    // cancelled or expired batch defers only when it reports finished work.
    // バッチが確定していても結果ファイルが未公開なら待つ。
    // ここで回収すると全項目を「結果行なし」として、課金済みの要求を再度有料で試すよう促してしまう。
    // completed で request_counts がなければ結果がある前提で待ち、キャンセルや失効の場合は完了した作業が報告された場合だけ待つ。
    const finished = harvestJob?.request_counts?.completed;
    if (
      harvestJob &&
      !harvestJob.output_file_id &&
      !harvestJob.error_file_id &&
      (harvestJob.status === 'completed'
        ? finished !== 0
        : (harvestJob.status === 'cancelled' ||
            harvestJob.status === 'expired') &&
          (finished ?? 0) > 0)
    ) {
      deps.out(
        `${batchId} is ${harvestJob.status} but its result file is not available yet; collect again shortly.`,
      );
      return;
    }

    const finalStatus = harvestJob?.status ?? attempt.finalStatus;
    if (harvestJob) {
      const errors = jobErrorsOf(harvestJob);
      if (errors.length > 0) attempt.jobErrors = errors;
      settledErrors.push(...errors);
    }

    const attemptDir = store.attemptDir(task.id, attempt.attempt);
    fs.mkdirSync(attemptDir, { recursive: true, mode: PRIVATE_DIR_MODE });
    // A recorded local copy that has since disappeared is downloaded again
    // rather than read as "the batch produced nothing". A result file the
    // provider no longer has (404) will never come back: its missing items
    // fail below instead of wedging the attempt on every collect.
    // 記録済みのローカルコピーが消えていれば再ダウンロードする。
    // 「バッチの結果が空」とは扱わない。
    // プロバイダー側にもない結果ファイル（404）は戻らないので、回収のたびに処理を止めず、足りない項目を後で失敗にする。
    let downloadedThisPass = false;
    let resultsGone = false;
    // 【補足】ファイル ID があり、記録済みのローカルコピーが無い場合だけダウンロードする。
    // 404 は「provider 側にもう無い」ので resultsGone を立てて undefined を返し、それ以外のエラーは呼び出し元へ投げる。
    const download = async (
      fileId: string | undefined,
      recorded: string | undefined,
      name: string,
    ): Promise<string | undefined> => {
      if (!fileId || (recorded && fs.existsSync(recorded))) return recorded;
      const target = path.join(attemptDir, name);
      try {
        await api.downloadFile(deps.ep, fileId, target);
      } catch (error) {
        if ((error as BatchApiError).status !== 404) throw error;
        resultsGone = true;
        return undefined;
      }
      downloadedThisPass = true;
      return target;
    };
    if (harvestJob) {
      attempt.outputPath = await download(
        harvestJob.output_file_id,
        attempt.outputPath,
        'output.jsonl',
      );
      store.save(task);
      attempt.errorPath = await download(
        harvestJob.error_file_id,
        attempt.errorPath,
        'error.jsonl',
      );
      store.save(task);
    }

    const seen = new Set<string>();
    const usage = {
      promptTokens: 0,
      completionTokens: 0,
      requests: 0,
      missing: 0,
    };
    /** Whether this pass actually read a local result file. */
    // 今回の処理で実際にローカルの結果ファイルを読んだかどうか。
    let parsedAFile = false;
    const reportMalformed = (message: string) =>
      deps.err(`[batch] attempt ${attempt.attempt}: skipping ${message}`);
    // The item a result line belongs to, if it is one of this attempt's.
    // この試行に属する結果行であれば、その行に対応する項目。
    // 【補足】custom_id は batch-task.ts の customIdOf() で「項目 ID + 試行番号」を符号化した文字列。
    // parseCustomId() で分解し、この試行の番号と一致する場合だけ項目を返す。
    const itemOf = (customId: string | undefined) => {
      const identity = customId ? parseCustomId(customId) : undefined;
      return identity?.attempt === attempt.attempt
        ? itemById.get(identity.itemId)
        : undefined;
    };
    if (attempt.outputPath && fs.existsSync(attempt.outputPath)) {
      parsedAFile = true;
      for (const line of parseOutputJsonl(
        fs.readFileSync(attempt.outputPath, 'utf8'),
        reportMalformed,
      )) {
        const item = itemOf(line.custom_id);
        if (!item) {
          deps.err(
            `[batch] ignoring result with unknown custom_id "${line.custom_id ?? ''}"`,
          );
          continue;
        }
        if (seen.has(item.id)) {
          deps.err(`[batch] ignoring duplicate result for item "${item.id}"`);
          continue;
        }
        seen.add(item.id);
        // Billed whatever happens to the item next, so counted before any
        // skip; recomputed from the whole file each time, so re-collecting
        // neither double-counts nor erases it.
        // その後の項目の扱いによらず課金済みなので、スキップする前に利用量を数える。
        // 毎回ファイル全体から計算するため、再回収で二重計上したり消したりしない。
        if (line.response?.body !== undefined) {
          const perRequest = usageOfBody(line.response.body);
          usage.requests += 1;
          if (perRequest) {
            usage.promptTokens += perRequest.promptTokens;
            usage.completionTokens += perRequest.completionTokens;
          } else {
            usage.missing += 1;
          }
        }
        // Only the item's latest attempt may move it. Replaying an older
        // attempt's failure while a retry runs would otherwise re-open it
        // for another (billed) retry; a delivered item is terminal.
        // 項目の状態を変更できるのは最新の試行だけ。
        // 再試行中に以前の失敗を再適用すると、さらに有料の再試行ができてしまう。
        // 配信済みは終端状態。
        if (item.state === 'delivered' || !ownedBy(item, attempt)) {
          continue;
        }
        const verdict = classifyResult(line);
        if (verdict.kind === 'failed') {
          item.state = 'failed';
          item.lastError = verdict.reason;
          item.heldReason = undefined;
          item.truncated = verdict.truncated || undefined;
          continue;
        }
        // A target that cannot be written (it is a directory, a parent is a
        // file, no permission) holds its item; it must not stop the others.
        // 保存先がディレクトリ、親がファイル、権限不足などで書けなければ、その項目を保留する。
        // 他の項目の配信は続ける。
        let outcome: DeliveryOutcome;
        try {
          outcome = deliverResult(
            item,
            verdict.content,
            task.projectRoot,
            item.sourceSha256,
          );
        } catch (error) {
          outcome = {
            kind: 'held',
            reason: `cannot write target "${item.target}": ${error instanceof Error ? error.message : String(error)}`,
          };
        }
        if (outcome.kind === 'delivered') {
          item.state = 'delivered';
          item.deliveredSha256 = sha256(verdict.content);
          item.lastError = undefined;
          item.heldReason = undefined;
        } else {
          item.state = 'held';
          item.heldReason = outcome.reason;
          item.sourceChanged = outcome.sourceChanged;
          item.lastError = undefined;
        }
      }
    }
    if (attempt.errorPath && fs.existsSync(attempt.errorPath)) {
      parsedAFile = true;
      for (const line of parseOutputJsonl(
        fs.readFileSync(attempt.errorPath, 'utf8'),
        reportMalformed,
      )) {
        const item = itemOf(line.custom_id);
        if (!item || seen.has(item.id)) continue;
        seen.add(item.id);
        // Same rule as the output loop.
        // 出力を処理するループと同じ規則を使う。
        if (item.state === 'delivered' || !ownedBy(item, attempt)) {
          continue;
        }
        item.state = 'failed';
        item.lastError = `provider reported failure: ${JSON.stringify(line.error ?? line).slice(0, 300)}`;
      }
    }
    // An incomplete harvest is downloaded again once before missing items
    // can fail or remote originals can be deleted (a download cut short
    // looks exactly like this). Short again from fresh copies means the
    // provider's file itself is unusable: finish the harvest — missing
    // items fail with that reason, and the remote files are kept for
    // inspection — rather than wedge the attempt on every collect.
    // ダウンロードの中断でも不完全な結果に見えるので、欠けた項目を失敗にしたりリモートの原本を消したりする前に一度だけ取得し直す。
    // 新しいコピーでも不足していればプロバイダー側のファイル自体が使えない。
    // 毎回回収を止めるのでなく、欠けた項目は理由を添えて失敗にして回収を終え、リモートファイルは調査用に残す。
    const reported = harvestJob?.request_counts?.completed ?? 0;
    const short =
      harvestJob !== undefined &&
      !resultsGone &&
      (attempt.outputPath !== undefined || attempt.errorPath !== undefined) &&
      seen.size < reported;
    if (short && !(downloadedThisPass && attempt.harvestShort)) {
      attempt.outputPath = undefined;
      attempt.errorPath = undefined;
      attempt.harvestShort = true;
      attempt.usage = usage;
      refreshTaskStatus(task);
      store.save(task);
      throw new Error(
        `result files account for ${seen.size} of ${reported} finished request(s); ` +
          `remote files were kept and missing items were not marked failed — collect again to download fresh copies`,
      );
    }
    for (const itemId of attempt.itemIds) {
      const item = itemById.get(itemId);
      if (item && item.state === 'submitted' && ownedBy(item, attempt)) {
        item.state = 'failed';
        // A batch rejected as a whole leaves no per-line output: name the
        // provider's reason instead of a bare "no result line".
        // バッチ全体が拒否されたときは個別の出力が存在しない。
        // 「結果行なし」だけでなくプロバイダーが挙げた理由を伝える。
        item.lastError = attempt.jobErrors?.length
          ? `batch ${finalStatus ?? 'failed'}: ${attempt.jobErrors[0]}`
          : resultsGone
            ? "the provider no longer has this batch's result file (404)"
            : short
              ? `the provider's result file has no usable line for this request ` +
                `(${seen.size} of ${reported} finished requests mapped, after a fresh download)`
              : finalStatus && finalStatus !== 'completed'
                ? `batch ${finalStatus} before this request produced a result`
                : 'no result line for this request in the settled batch';
      }
    }
    if (harvestJob) attempt.finalStatus = harvestJob.status;
    // A pass that read no local result file recomputed nothing, so writing
    // these empty totals back would erase the billed usage of an
    // already-collected attempt whose local copy has since gone.
    // ローカルの結果ファイルを一つも読まなければ利用量も再計算できていない。
    // 空の合計値を書き戻すと、回収後にローカルコピーを失った試行の課金記録まで消えてしまう。
    if (parsedAFile) attempt.usage = usage;
    refreshTaskStatus(task);
    store.save(task);

    if (harvestJob) {
      // Harvested: from here the attempt blocks nothing, whatever happens
      // to the remote cleanup below.
      // 回収が完了したので、以降のリモートの後始末がどうなってもこの試行が他の操作を妨げることはない。
      if (firstHarvest) settledNow += 1;
      attempt.collected = true;
      attempt.harvestShort = undefined;
      store.save(task);
    }
    if (short && harvestJob) {
      attempt.remoteKept = true;
      store.save(task);
      deps.err(
        `[batch] warning: kept the remote files of ${batchId} for inspection ` +
          `(${[harvestJob.input_file_id, harvestJob.output_file_id, harvestJob.error_file_id].filter(Boolean).join(', ')}); ` +
          `its result file could not be read in full.`,
      );
    } else if (job && attempt.collected && attempt.remoteCleaned !== true) {
      // Results are safely local now; uploaded files otherwise live on
      // the provider until somebody deletes them. A failed deletion is
      // retried by the next manual collect; it never fails the collect and
      // never blocks retry, cancel or clean.
      // 結果をローカルに保存できた。
      // アップロード済みファイルは誰かが消すまでプロバイダー側に残るので削除する。
      // 失敗した削除は次の手動回収でやり直し、回収自体は失敗とせず、再試行、キャンセル、後始末も妨げない。
      let failed = 0;
      for (const fileId of [
        job.input_file_id,
        job.output_file_id,
        job.error_file_id,
      ]) {
        if (!fileId) continue;
        try {
          await api.deleteFile(deps.ep, fileId);
        } catch (error) {
          // Already gone (deleted by an earlier pass, or expired): done.
          // すでに消えていれば、以前の処理での削除か期限切れなので完了として扱う。
          if ((error as BatchApiError).status === 404) continue;
          failed += 1;
          deps.err(
            `[batch] warning: could not delete remote file ${fileId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      attempt.remoteCleaned = failed === 0;
      store.save(task);
    }
  };
  for (const attempt of openAttempts) {
    try {
      await collectAttempt(attempt);
    } catch (error) {
      attemptFailures.push(
        `${attempt.batchId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const delivered = task.items.filter((item) => item.state === 'delivered');
  const held = task.items.filter((item) => item.state === 'held');
  const failed = task.items.filter((item) => item.state === 'failed');
  const running = task.items.filter(
    (item) => item.state === 'submitted' || item.state === 'pending',
  );
  deps.out(
    `task ${task.id}: ${delivered.length} delivered, ${held.length} held, ${failed.length} failed, ${running.length} awaiting a settled batch`,
  );
  for (const item of held) {
    deps.out(`  held: ${item.id} — ${item.heldReason}`);
  }
  for (const item of failed) {
    deps.out(`  failed: ${item.id} — ${item.lastError}`);
  }
  for (const error of settledErrors) {
    deps.out(`  provider error: ${error}`);
  }
  const total = {
    promptTokens: 0,
    completionTokens: 0,
    requests: 0,
    missing: 0,
  };
  for (const attempt of task.attempts) {
    if (!attempt.usage) continue;
    total.promptTokens += attempt.usage.promptTokens;
    total.completionTokens += attempt.usage.completionTokens;
    total.requests += attempt.usage.requests;
    total.missing += attempt.usage.missing ?? 0;
  }
  if (total.requests > 0) {
    deps.out(
      `Batch usage, all attempts: ${total.promptTokens.toLocaleString()} in / ${total.completionTokens.toLocaleString()} out tokens across ${total.requests} request(s)` +
        (total.missing > 0
          ? ` — INCOMPLETE: ${total.missing} request(s) reported no usage, so these totals are a lower bound`
          : '') +
        `. Kept out of the interactive session's cache statistics; preparation in the session is not included.`,
    );
  }
  if (failed.length > 0) {
    deps.out(`retry failed items with: qwen batch retry ${task.id}`);
  }
  if (held.length > 0) {
    deps.out(
      `resolve the held conflicts above, then re-run: qwen batch collect ${task.id}`,
    );
  }
  const summary: CollectSummary = {
    taskId: task.id,
    settled: settledNow,
    delivered: delivered.filter((item) => !deliveredBefore.has(item.id)),
    held,
    failed,
    awaiting: running.length,
    jobErrors: settledErrors,
  };
  if (attemptFailures.length > 0) {
    for (const failure of attemptFailures) {
      deps.out(`  could not collect ${failure}`);
    }
    // Callers that report progress (auto-collect) still get what changed.
    // 自動回収などの進捗を出す呼び出し元には、ここでも変わった内容を返す。
    // 【補足】Object.assign で Error オブジェクトに summary プロパティを後付けする。
    // batch-auto-collect.ts の collectOne() は `(error as { summary? }).summary` でこれを取り出し、部分的な成果を通知する。
    throw Object.assign(
      new Error(`collect incomplete: ${attemptFailures.join('; ')}`),
      { summary },
    );
  }
  return summary;
}

export interface RetryOptions {
  /** Output limit for the new attempt; required to resend truncated items. */
  // 新しい試行で使う出力上限。
  // 打ち切られた項目を再送する際に必要。
  maxOutputTokens?: number;
}

// 【補足】`qwen batch retry <task> [--max-output-tokens N]` の本体。タスクのロック内で retryLocked() を実行する。
export async function retryTask(
  deps: WorkflowDeps,
  taskId: string,
  options: RetryOptions = {},
): Promise<void> {
  const store = new BatchTaskStore(batchHomeDir(deps.env));
  await store.withLock(
    taskId,
    () => retryLocked(deps, store, taskId, options),
    { waitMs: deps.lockWaitMs },
  );
}

// 【補足】再試行の手順:
//   1. 成否不明の送信があれば拒否（先に collect で照合させる）。
//   2. 対象を選ぶ: failed、元文書が変わって held になったもの、一度もバッチにならなかった pending。
//   3. 出力切れ（truncated）の項目は、より大きい --max-output-tokens がない限り除外する（同じ失敗で再課金されるため）。
//   4. 未回収のバッチがあれば拒否（結果が既にあるかもしれないのに再度支払うのを防ぐ）。
//   5. 新しい試行番号で組み立て → 予算チェック → submitAttempt() で送信。
async function retryLocked(
  deps: WorkflowDeps,
  store: BatchTaskStore,
  taskId: string,
  options: RetryOptions,
): Promise<void> {
  const task = store.load(taskId);
  assertSameEndpoint(task, deps.ep);

  if (task.attempts.some(isAmbiguous)) {
    throw new Error(
      `task ${taskId} has an ambiguous submission; run \`qwen batch collect ${taskId}\` to reconcile before retrying.`,
    );
  }
  // Failed items, plus items whose only submission provably never became a
  // batch (e.g. an unconfirmed create the user reset to "intent").
  // 失敗した項目に加え、唯一の送信がバッチにならなかったと確定している項目も含める。
  // たとえば、未確認の作成を利用者が intent に戻した場合。
  const createdIds = new Set(
    task.attempts
      .filter((attempt) => attempt.submitState === 'created')
      .flatMap((attempt) => attempt.itemIds),
  );
  // Items held because their source changed since submission need a new
  // request against the new source; other held items need the user.
  // 送信後に元文書が変わったため保留された項目には、新しい元文書を使う要求が必要。
  // 他の保留項目は利用者が対処する。
  const candidates = task.items.filter(
    (item) =>
      item.state === 'failed' ||
      (item.state === 'held' && item.sourceChanged) ||
      (item.state === 'pending' && !createdIds.has(item.id)),
  );
  // A truncated item resent with the same output limit fails the same way
  // and is billed again: it needs a larger limit, not another attempt.
  // 途中で切れた項目を同じ出力上限で再送すると、課金されて同じ失敗を繰り返す。
  // 必要なのは単なるやり直しでなく上限の引き上げ。
  const truncated = candidates.filter((item) => item.truncated);
  const newLimit = options.maxOutputTokens;
  if (newLimit !== undefined) {
    for (const item of truncated) {
      const previous = outputLimitOf(
        task,
        task.attempts.find((a) => a.attempt === item.lastAttempt)
          ?.maxOutputTokens,
      );
      if (previous !== undefined && newLimit <= previous) {
        throw new Error(
          `item "${item.id}" was truncated at ${previous} output tokens; ` +
            `--max-output-tokens ${newLimit} would fail the same way. Pass a larger value.`,
        );
      }
    }
  } else if (truncated.length > 0) {
    deps.out(
      `skipping ${truncated.length} truncated item(s) (${truncated.map((item) => item.id).join(', ')}): ` +
        `resending with the same output limit would fail the same way and be billed again. ` +
        `Retry them with --max-output-tokens <larger limit>.`,
    );
  }
  const retryItems =
    newLimit === undefined
      ? candidates.filter((item) => !item.truncated)
      : candidates;
  if (retryItems.length === 0) {
    if (truncated.length > 0) return;
    const awaiting = task.items.filter(
      (item) => item.state === 'submitted',
    ).length;
    deps.out(
      `task ${taskId}: nothing to retry — no failed items` +
        (awaiting > 0
          ? `; ${awaiting} item(s) still await their batch (\`qwen batch collect ${taskId}\`)`
          : '') +
        ` (held target conflicts need resolving; then run \`qwen batch collect ${taskId}\`).`,
    );
    return;
  }
  for (const attempt of task.attempts) {
    if (
      attempt.submitState === 'created' &&
      attempt.batchId &&
      !attempt.collected
    ) {
      // Running, or settled with results that may already hold what we are
      // about to pay for again: either way, collect (or cancel) comes first.
      // まだ実行中の場合も、確定した結果にこれから再び料金を払おうとしている内容が含まれる場合も、まず回収またはキャンセルが必要。
      throw new Error(
        `batch ${attempt.batchId} is not collected yet and may still be running; ` +
          `run \`qwen batch collect ${taskId}\` (or cancel it) before retrying.`,
      );
    }
  }
  const attemptNumber = task.attempts.length + 1;
  const attempt: TaskAttempt = {
    attempt: attemptNumber,
    itemIds: retryItems.map((item) => item.id),
    submitState: 'intent',
    ...(newLimit === undefined ? {} : { maxOutputTokens: newLimit }),
  };
  task.attempts.push(attempt);
  // The budget must bind what is actually submitted: assemble the real
  // retry requests (sources are re-read now) instead of extrapolating from
  // the original run's per-item average, which undercounts a retry whose
  // failed items are the large ones — or whose sources grew since `run`.
  // 予算は実際に送る要求に対して適用する。
  // 元文書を読み直して本物の再試行要求を組み立てる。
  // 最初の実行の平均を使うと、大きな項目だけが失敗したり run 後に元文書が膨らんだりしたとき、費用を過小評価してしまう。
  const assembly = assembleAttempt(
    task,
    attemptNumber,
    attempt.itemIds,
    attempt.maxOutputTokens,
  );
  const cost = costLine(assembly, deps.env);
  // The plan's budget binds every submission, not just the first.
  // 計画の予算は初回だけでなく、すべての送信に適用する。
  enforceBudget(task.plan, cost);
  deps.out(
    `retrying ${retryItems.length} item(s) as attempt ${attemptNumber}` +
      `${newLimit === undefined ? '' : ` with max output ${newLimit} tokens`}: ${cost.text}`,
  );
  await submitAttempt(deps, task, attempt, store, assembly);
  deps.out(`collect later with: qwen batch collect ${task.id}`);
}

/**
 * Preflight for `/batch-api`: prove the credentials, endpoint and Batch
 * route work, and show what a run would freeze — before the agent spends
 * anything on preparation. Makes no billed request.
 */
// /batch-api の事前確認。
// エージェントが準備に費用をかける前に、認証情報、エンドポイント、Batch ルートが使えることを調べ、実行時に固定される内容を示す。
// 課金対象の要求は送らない。
// 【補足】api.probe() は `GET /batches?limit=1`（課金されない一覧取得）で、キーと Batch ルートが有効かを確かめる。
export async function checkReadiness(deps: WorkflowDeps): Promise<void> {
  const api = deps.api ?? liveApi;
  await api.probe(deps.ep);
  const request = freezeRequest(deps.ep.generationConfig, deps.ep.model);
  const frozenLimit = request.params[outputBudgetKey(request.params)];
  deps.out(
    `ready: ${new URL(deps.ep.baseUrl).host} accepts Batch requests with these credentials (nothing was billed)`,
  );
  deps.out(
    `model ${deps.ep.model}, ${describeThinking(request)}, max output ` +
      `${typeof frozenLimit === 'number' ? `${frozenLimit} tokens` : 'provider default'}`,
  );
  for (const note of request.notes) deps.out(`note: ${note}`);
  const priced =
    unitPrice(deps.env, ENV_PRICE_INPUT) !== undefined &&
    unitPrice(deps.env, ENV_PRICE_OUTPUT) !== undefined;
  deps.out(
    priced
      ? 'unit prices configured: runs show a dollar estimate and can apply a maxCostUsd gate'
      : `no unit prices (${ENV_PRICE_INPUT}, ${ENV_PRICE_OUTPUT}): estimates are token-only and a plan must not set maxCostUsd`,
  );
}

/** Local only: reads the task store; no endpoint or credentials needed. */
// ローカルのタスクストアを読むだけで、エンドポイントや認証情報は不要。
// 【補足】`Pick<WorkflowDeps, 'env' | 'out' | 'err'>` は WorkflowDeps から指定したプロパティだけを持つ型を作るユーティリティ型。
// 一覧表示には接続先（ep）が不要なので、必要なものだけを要求している。
export async function listTasks(
  deps: Pick<WorkflowDeps, 'env' | 'out' | 'err'>,
): Promise<void> {
  const store = new BatchTaskStore(batchHomeDir(deps.env));
  // A record this build cannot parse is skipped, not hidden: it can hold a
  // paid batch, so name it and the reason instead of listing around it.
  // このビルドで解析できない記録には課金済みバッチが含まれる可能性がある。
  // 処理は飛ばすが、一覧から黙って隠さず名前と理由を示す。
  let unreadable = 0;
  const tasks = store.list(undefined, (detail) => {
    unreadable++;
    deps.err(`[batch] skipping unreadable task record ${detail}`);
  });
  if (tasks.length === 0) {
    deps.out(
      unreadable > 0
        ? `no readable batch tasks under ${batchHomeDir(deps.env)} (${unreadable} unreadable)`
        : `no batch tasks under ${batchHomeDir(deps.env)}`,
    );
    return;
  }
  for (const task of tasks) {
    // Derive rather than trust the stored rollup: a process that died
    // mid-create never got to record `submit-unknown`.
    // 保存済みの集計値に頼らず計算し直す。
    // 作成途中でプロセスが終了した場合は submit-unknown を記録できていないため。
    refreshTaskStatus(task);
    const delivered = task.items.filter(
      (item) => item.state === 'delivered',
    ).length;
    const latest = task.attempts.at(-1);
    deps.out(
      `${task.id}\t${task.status}\t${delivered}/${task.items.length} delivered` +
        `${latest?.batchId ? `\tbatch ${latest.batchId}` : ''}\tupdated ${task.updatedAt}\t${task.projectRoot}`,
    );
  }
}

export interface CleanOptions {
  /** Delete even though a batch may still be running or uncollected. */
  // バッチがまだ実行中または未回収の可能性があっても削除する。
  force?: boolean;
}

/**
 * Delete a task's local record. Local only: nothing is cancelled and no
 * remote file is deleted, and the record is the only way to collect results
 * or reconcile an ambiguous submission — so refuse while either could still
 * be needed, unless forced.
 */
// ローカルのタスク記録を削除する。
// バッチのキャンセルやリモートファイルの削除はしない。
// この記録が結果の回収や成否不明の送信を照合する唯一の手段なので、まだどちらかが必要な可能性があれば、強制指定を除き拒否する。
// 【補足】`qwen batch clean <task> [--force]` の本体。拒否条件: 未回収・成否不明のバッチがある、または
// 保留中（held）の結果がある（リモートは削除済みなので記録が唯一のコピー）。--force でも警告は必ず出す。
export async function cleanTask(
  deps: Pick<WorkflowDeps, 'env' | 'out' | 'err' | 'lockWaitMs'>,
  taskId: string,
  options: CleanOptions = {},
): Promise<void> {
  const store = new BatchTaskStore(batchHomeDir(deps.env));
  await store.withLock(
    taskId,
    async () => {
      const task = store.load(taskId);
      const open = task.attempts.filter(
        (attempt) =>
          isAmbiguous(attempt) ||
          (attempt.submitState === 'created' && !attempt.collected),
      );
      if (open.length > 0 && !options.force) {
        throw new Error(
          `task ${taskId} has ${open.length} batch submission(s) that may still be running, billing, or holding uncollected results ` +
            `(${open.map((attempt) => attempt.batchId ?? `attempt ${attempt.attempt}, unreconciled`).join(', ')}). ` +
            `Collect or cancel first — deleting the record loses the only way to do either — or pass --force.`,
        );
      }
      for (const attempt of open) {
        deps.err(
          `[batch] warning: ${attempt.batchId ?? `attempt ${attempt.attempt}`} was not cancelled; it may still run and bill.`,
        );
      }
      // A held item's result exists only in this record once the remote
      // files are deleted: removing it destroys the only copy of a paid
      // generation, with no way back.
      // リモートファイルが削除された後、保留中の項目の結果があるのはこの記録だけ。
      // これを消すと課金済みの生成結果の唯一のコピーが失われ、元に戻せない。
      const held = task.items.filter((item) => item.state === 'held');
      if (held.length > 0 && !options.force) {
        throw new Error(
          `task ${taskId} still holds ${held.length} undelivered result(s) (${held
            .map((item) => item.id)
            .join(
              ', ',
            )}); the remote copies are already deleted, so this record is their only one. ` +
            `Resolve the held targets and re-run \`qwen batch collect ${taskId}\`, or pass --force.`,
        );
      }
      if (held.length > 0) {
        // Forced, so say what the force cost: an uncancelled batch above gets
        // a warning, and destroying a paid result silently is the worse of
        // the two to leave unannounced.
        // 強制指定によって失うものを明示する。
        // キャンセルされていないバッチは上で警告するが、有料の結果を消すことを黙っている方が深刻なので、こちらも伝える。
        deps.err(
          `[batch] warning: ${held.length} undelivered result(s) (${held
            .map((item) => item.id)
            .join(', ')}) were the only copy; the remote files are already ` +
            `deleted, so they are now lost.`,
        );
      }
      // Cleanup that failed, or files kept for inspection, outlive the
      // record: name them, since nothing will delete them afterwards.
      // 削除に失敗したファイルや確認用に残したファイルは記録を削除した後も存続し、それ以降はどの処理も削除しないため名前を知らせる。
      const leftRemote = task.attempts.filter(
        (attempt) => attempt.collected && attempt.remoteCleaned !== true,
      );
      if (leftRemote.length > 0) {
        deps.err(
          `[batch] note: the remote files of ${leftRemote.map((attempt) => attempt.batchId).join(', ')} ` +
            `were not deleted; remove them in the provider console if they are no longer needed.`,
        );
      }
      store.remove(taskId);
      deps.out(`removed local record of task ${taskId}`);
    },
    { waitMs: deps.lockWaitMs },
  );
}

export async function cancelTask(
  deps: WorkflowDeps,
  taskId: string,
): Promise<void> {
  const store = new BatchTaskStore(batchHomeDir(deps.env));
  await store.withLock(taskId, () => cancelLocked(deps, store, taskId), {
    waitMs: deps.lockWaitMs,
  });
}

// 【補足】`qwen batch cancel <task>` の本体（cancelTask() からロック内で呼ばれる）。最新の未回収バッチを選び、
// 既に確定していれば collect を案内し、そうでなければ取り消しを要求する。取り消しは非同期で即座には完了しない。
// `[...task.attempts].reverse()` は配列をコピーしてから逆順にする（reverse() は元の配列を書き換えるため）。
async function cancelLocked(
  deps: WorkflowDeps,
  store: BatchTaskStore,
  taskId: string,
): Promise<void> {
  const api = deps.api ?? liveApi;
  const task = store.load(taskId);
  assertSameEndpoint(task, deps.ep);
  // A lost create answer may be a live, billing batch; reconcile it first
  // rather than cancel an older, already-collected attempt in its place.
  // 作成の応答が失われてもバッチが動いて課金中の可能性がある。
  // 代わりに以前の回収済み試行をキャンセルしないよう、まず今回の試行を照合する。
  if (task.attempts.some(isAmbiguous)) {
    throw new Error(
      `task ${taskId} has an ambiguous submission that may exist and be billing; ` +
        `run \`qwen batch collect ${taskId}\` to reconcile it before cancelling.`,
    );
  }
  const attempt = [...task.attempts]
    .reverse()
    .find(
      (candidate) =>
        candidate.submitState === 'created' &&
        candidate.batchId &&
        !candidate.collected,
    );
  if (!attempt) {
    throw new Error(
      `task ${taskId} has no submitted batch to cancel (nothing was billed for generation yet).`,
    );
  }
  const job = await api.getBatch(deps.ep, attempt.batchId as string);
  if (SETTLED_STATUSES.has(job.status)) {
    deps.out(
      `${attempt.batchId} already settled (${job.status}); run \`qwen batch collect ${taskId}\` to pick up results.`,
    );
    return;
  }
  const cancelled = await api.cancelBatch(deps.ep, attempt.batchId as string);
  deps.out(
    `${cancelled.id} is ${cancelled.status}; already-completed requests are still billed. ` +
      `Run \`qwen batch collect ${taskId}\` once it settles to harvest partial results.`,
  );
}
