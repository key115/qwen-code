/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// File for 'qwen batch' — the deterministic executor behind `/batch-api`.
// Batch runs at half the realtime price with a >=24h completion window, so it
// is a fan-out tool for many independent single-turn requests, not a path for
// the agent loop. Design: docs/design/2026-09-23-batch-api-design.md
// qwen batch は /batch-api を支える決定的な実行処理。
// 料金はリアルタイムの半額で、完了期限は24時間以上。
// 多数の独立した1ターンの要求を並行して扱うためのもので、エージェントの対話ループには使わない。
// 設計は docs/design/2026-09-23-batch-api-design.md を参照。
//
// 【補足】このファイルの役割: `qwen batch` コマンド（run / collect / retry / cancel / list / check / clean）の
// yargs 定義と、Batch API 用エンドポイント（API キー・ベース URL・モデル）の解決処理。
// 実際のワークフロー（計画の組み立て・アップロード・結果回収）は batch-workflow.ts にある。
// 主な呼び出し元: register-top-level-commands.ts（コマンド登録）、
// startup/startup-prefetch.ts（対話セッション中の自動回収 batch-auto-collect.ts に resolveEndpoint を渡す）。
// 通常の CLI 起動と違い Config を構築しないため、プロキシ/TLS 設定をここで自前で適用している点に注意。
import { commandMetadata } from './command-metadata.js';
import type { Argv, CommandModule } from 'yargs';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { isTlsVerificationDisabled } from '@qwen-code/qwen-code-core/utils/runtimeFetchOptions.js';
import { loadSettings } from '../config/settings.js';
import {
  collectProviderModelsForProtocol,
  getAuthTypeFromEnv,
  resolveCliGenerationConfig,
} from '../utils/modelConfigUtils.js';
import {
  ignoreBrokenPipe,
  writeStderrLine,
  writeStdoutLine,
} from '../utils/stdioHelpers.js';
import { resolveProxy } from './channel/proxy.js';
import {
  runPlan,
  collectTask,
  listTasks,
  retryTask,
  cancelTask,
  checkReadiness,
  cleanTask,
  type WorkflowDeps,
} from './batch-workflow.js';
import type { GenerationConfigLike } from './batch-docs.js';

// 【補足】ベース URL 未設定時の既定値（Alibaba Cloud DashScope の OpenAI 互換エンドポイント）。
const DEFAULT_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

// 【補足】Batch API を呼ぶために必要な接続情報。resolveEndpoint() が作り、
// batch-workflow.ts の WorkflowDeps.ep として各処理に渡される。
export interface BatchEndpoint {
  apiKey: string;
  baseUrl: string;
  model: string;
  /** The selected model generation config, frozen into workflow requests. */
  // 選択したモデルの生成設定。
  // ワークフローの各要求にその時点の値を固定する。
  generationConfig?: GenerationConfigLike;
}

// 【補足】OpenAI 互換 Batch API の `/batches` が返すジョブオブジェクトの形（必要なフィールドのみ）。
// プロパティ名がスネークケースなのは API の JSON をそのまま型付けしているため。
// 時刻は UNIX 秒。status は validating / in_progress / completed / failed / expired / cancelled など。
export interface BatchJob {
  id: string;
  status: string;
  request_counts?: { total?: number; completed?: number; failed?: number };
  created_at: number;
  in_progress_at?: number;
  completed_at?: number;
  expires_at?: number;
  input_file_id?: string;
  output_file_id?: string;
  error_file_id?: string;
  /** Job-level failures (validation, unsupported model, …). */
  // ジョブ全体の失敗。
  // 入力検証や非対応モデルなどが該当する。
  errors?: {
    data?: Array<{ code?: string; message?: string; line?: number | null }>;
  };
}

/**
 * Resolve the API key, base URL, and default model the same way the
 * interactive CLI does, then require OpenAI-compatible key auth: Qwen OAuth
 * tokens and non-DashScope endpoints have no `/batches` route.
 */
// 対話 CLI と同じ方法で API キー、ベース URL、既定モデルを決め、OpenAI 互換のキー認証であることを確認する。
// Qwen OAuth トークンや DashScope 以外のエンドポイントには /batches ルートがない。
export function resolveEndpoint(
  env: Record<string, string | undefined> = process.env,
  options: {
    /** An interactive session's already-loaded settings; re-reading them
     * from disk mid-session could even rewrite a half-edited file. */
    // 対話セッションが読み込み済みの設定。
    // セッション中に改めて読むと、編集中のファイルを書き直してしまうこともある。
    settings?: ReturnType<typeof loadSettings>['merged'];
    /** Where resolver warnings go; stderr would draw over a TUI. */
    // 設定解決時の警告の出力先。
    // 標準エラーに直接出すと TUI の表示に重なる。
    warn?: (message: string) => void;
  } = {},
): BatchEndpoint {
  // 【補足】処理の流れ:
  //   1. settings.batch（バッチ専用のモデル選択）が指定されていれば、modelProviders から
  //      該当エントリをちょうど 1 件に特定し、その経路だけを使うよう settings と env を差し替える。
  //   2. 認証方式が OpenAI 互換（API キー）でなければ拒否（Qwen OAuth では Batch API を使えない）。
  //   3. 対話 CLI と同じ resolveCliGenerationConfig で API キー・URL・モデル・生成設定を解決する。
  //   4. 解決後の実効プロトコルを再検証し、警告を出してから BatchEndpoint を返す。
  // `??` は左辺が null/undefined のときだけ右辺を使う演算子（Java の Objects.requireNonNullElse に近い）。
  let settings = options.settings ?? loadSettings().merged;
  const batch = settings.batch;
  if (batch?.model || batch?.authType || batch?.baseUrl) {
    if (!batch.model?.trim()) {
      throw new Error('Set batch.model to a modelProviders model ID.');
    }
    if (batch.authType && batch.authType !== AuthType.USE_OPENAI) {
      throw new Error('batch.authType must be "openai" for DashScope Batch.');
    }
    const matches = collectProviderModelsForProtocol(
      settings.modelProviders,
      settings.providerProtocol,
      AuthType.USE_OPENAI,
    ).filter(
      (provider) =>
        provider.id === batch.model &&
        (!batch.baseUrl || provider.baseUrl === batch.baseUrl),
    );
    if (matches.length !== 1) {
      throw new Error(
        'batch.model must match exactly one chat-completions modelProviders entry; use batch.baseUrl to disambiguate duplicate IDs.',
      );
    }
    const provider = matches[0];
    if (!provider.baseUrl || !provider.envKey || !env[provider.envKey]) {
      throw new Error(
        'The Batch provider needs baseUrl and an envKey with a non-empty value in settings.env or the environment.',
      );
    }
    // Resolve only the selected route: ordinary chat credentials, endpoint and
    // generation defaults must never leak into an explicitly selected batch.
    // 明示的に選んだバッチの経路だけを解決する。
    // 通常のチャット用の認証情報、エンドポイント、生成設定の既定値を混入させない。
    settings = {
      ...settings,
      model: { name: provider.id, baseUrl: provider.baseUrl },
      modelProviders: { openai: [provider] },
      security: { auth: { selectedType: AuthType.USE_OPENAI } },
    };
    // 【補足】env も選んだプロバイダーの API キー用変数 1 つだけに絞る。OPENAI_API_KEY など
    // 通常チャット用の環境変数が誤って使われるのを防ぐ。`[provider.envKey]` は計算されたプロパティ名。
    env = { [provider.envKey]: env[provider.envKey] };
  }
  const selectedAuthType =
    settings.security?.auth?.selectedType ?? getAuthTypeFromEnv(env);
  if (
    selectedAuthType !== AuthType.USE_OPENAI &&
    selectedAuthType !== AuthType.USE_OPENAI_RESPONSES
  ) {
    throw new Error(
      `qwen batch needs an API key (auth type "openai") for a DashScope endpoint; current auth type is "${selectedAuthType ?? 'none'}".`,
    );
  }
  const { apiKey, baseUrl, model, warnings, authType, generationConfig } =
    resolveCliGenerationConfig({
      argv: {},
      settings,
      selectedAuthType,
      env,
    });
  // The resolver can change the wire: a model pinned to `wireApi: "responses"`
  // resolves an `openai` startup to `openai-responses`, which has no Batch
  // API. Refuse the effective protocol rather than the selected one, or the
  // upload succeeds and every line is rejected by the provider hours later.
  // 設定の解決で実際の通信方式が変わることがある。
  // wireApi: "responses" のモデルは openai で起動しても Batch API のない openai-responses になる。
  // 選択時ではなく解決後のプロトコルを検証し、アップロード成功から数時間後に全行を拒否されるのを防ぐ。
  if (authType !== AuthType.USE_OPENAI) {
    throw new Error(
      `qwen batch needs a model on the OpenAI-compatible chat-completions wire; ` +
        `"${model || 'the configured model'}" resolves to auth type "${authType ?? 'none'}".`,
    );
  }
  if (!apiKey) {
    throw new Error(
      'No API key found: set OPENAI_API_KEY or security.auth.apiKey.',
    );
  }
  // The resolver's model/provider diagnostics go to stderr (never stdout:
  // submit prints exactly one line there) so a misroute is visible before
  // the upload, not hours later as a provider rejection.
  // モデルやプロバイダーの解決に関する診断は標準エラーへ出し、submit の結果を厳密に1行だけ出す標準出力には混ぜない。
  // 経路の誤りを数時間後のプロバイダーによる拒否ではなく、アップロード前に知るため。
  const warn =
    options.warn ??
    ((message: string) => writeStderrLine(`warning: ${message}`));
  for (const warning of warnings ?? []) {
    warn(warning);
  }
  // 【補足】ベース URL 末尾の "/" を除去しておく（後で "/batches" 等を連結するときに "//" にならないように）。
  return {
    apiKey,
    baseUrl: (baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, ''),
    model,
    generationConfig,
  };
}

/** What the parsed `qwen batch …` invocation asked for, minus the subcommand. */
// 解析済みの qwen batch … の呼び出しからサブコマンドを除いた要求内容。
export interface BatchCliOptions {
  proxy?: string;
  insecure?: boolean;
}

/**
 * Install the process-wide proxy dispatcher and resolve the endpoint. This
 * command path never builds a `Config` (parseArguments exits right after the
 * subcommand handler), so neither the `Config.initialize` proxy install nor
 * loadCliConfig's `--insecure` env surfacing ever runs, and the global
 * `fetch` used below would dial out directly — ignoring a `--proxy` the
 * operator named explicitly — even when HTTPS_PROXY or settings.proxy is set.
 * One process runs a single subcommand, so this runs exactly once per
 * invocation.
 */
// プロセス共通のプロキシ用ディスパッチャーを設定し、エンドポイントを解決する。
// parseArguments はサブコマンドの直後に終了し、Config を構築しない。
// そのため Config.initialize のプロキシ設定や loadCliConfig の --insecure の環境への反映は動かず、この設定がないと後のグローバル fetch が --proxy の明示指定も HTTPS_PROXY や settings.proxy も無視して直接接続する。
// 1プロセスにつき1サブコマンドなので、呼び出しごとに1回だけ実行する。
export async function prepareEndpoint(
  env: Record<string, string | undefined> = process.env,
  cliOptions: BatchCliOptions = {},
): Promise<BatchEndpoint> {
  // Same route loadCliConfig uses: --insecure surfaces as QWEN_TLS_INSECURE,
  // and either one disables verification for the global fetch used here.
  // loadCliConfig と同じく --insecure は QWEN_TLS_INSECURE に反映され、どちらの指定でもここで使うグローバル fetch の検証が無効になる。
  if (cliOptions.insecure) process.env['QWEN_TLS_INSECURE'] = '1';
  if (
    isTlsVerificationDisabled() &&
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] !== '0'
  ) {
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
    writeStderrLine(
      'WARNING: TLS certificate verification is disabled (--insecure / QWEN_TLS_INSECURE); ' +
        'connections made by this command are vulnerable to man-in-the-middle attacks.',
    );
  }
  // 【補足】プロキシは --proxy > settings.proxy > HTTPS_PROXY 等の環境変数の優先順で決まり、
  // undici のグローバルディスパッチャーに設定される（以後の fetch がすべて経由する）。
  // 実装は channel/proxy.ts の resolveProxy をチャネル機能と共用している。
  await resolveProxy(
    cliOptions.proxy,
    loadSettings().merged.proxy as string | undefined,
  );
  return resolveEndpoint(env);
}

/** Read the CLI-level options every subcommand handler forwards. */
// 各サブコマンドのハンドラーから渡される CLI 全体のオプションを読み取る。
const cliOptionsOf = (argv: Record<string, unknown>): BatchCliOptions => ({
  proxy: argv['proxy'] as string | undefined,
  insecure: argv['insecure'] as boolean | undefined,
});

// 【補足】各サブコマンドのハンドラー本体を包む共通処理。例外はメッセージだけ標準エラーに出して
// 終了コード 1 を設定し、最後に stdout/stderr のバッファーが書き出されるまで待つ。
// stream.write('', cb) は「それまでに積まれた書き込みが処理されたら cb が呼ばれる」ことを利用した排出待ち。
async function run(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    writeStderrLine(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
  // parseArguments exits right after the handler: let queued output reach a
  // pipe first, or a long summary read by the agent is cut off.
  // ハンドラーの直後に parseArguments が終了する。
  // エージェントが読む長い要約が途切れないよう、終了前にキューの出力がパイプに届くのを待つ。
  await Promise.all(
    [process.stdout, process.stderr].map(
      (stream) =>
        new Promise<void>((resolve) => stream.write('', () => resolve())),
    ),
  );
}

// A session's auto-collector holds a task lock for a few seconds at most;
// waiting beats failing a command the user or agent just ran.
// セッションの自動回収がタスクのロックを持つのは長くても数秒程度なので、利用者やエージェントが実行したコマンドをすぐ失敗にせず、解放を待つ。
const LOCK_WAIT_MS = 15_000;

/** Deps shared by the agent-prepared workflow subcommands. */
// エージェントが用意するワークフローのサブコマンドが共有する依存関係。
const workflowDeps = (ep: BatchEndpoint): WorkflowDeps => ({
  ep,
  cwd: process.cwd(),
  env: process.env,
  out: writeStdoutLine,
  err: writeStderrLine,
  lockWaitMs: LOCK_WAIT_MS,
});

// 【補足】`qwen batch run <plan>`: /batch-api スキルが書いた計画 JSON から要求を組み立てて送信し、
// タスク記録を保存する。--dry-run で見積もりとスナップショットのダイジェスト（digest）を表示し、
// --expect <digest> で「確認した内容から変わっていない場合だけ送信」できる（二段階確認）。
// .check() は yargs の引数相互検証。文字列を返すとそれがエラーメッセージになる。
const runWorkflowCommand: CommandModule = {
  command: 'run <plan>',
  describe:
    'Run an agent-prepared batch plan: assemble requests, submit, record the task',
  builder: (yargs) =>
    yargs
      .positional('plan', {
        describe:
          'Plan JSON (usually written by the /batch-api skill): shared rules + source/target items',
        type: 'string',
        demandOption: true,
      })
      .option('dry-run', {
        describe:
          'Assemble and show items, frozen settings and the estimate without uploading; prints a snapshot digest',
        type: 'boolean',
        default: false,
      })
      .option('expect', {
        describe:
          'Submit only if the batch still matches this snapshot digest from --dry-run',
        type: 'string',
      })
      .check((argv) =>
        argv['dry-run'] && argv['expect'] !== undefined
          ? '--dry-run and --expect cannot be combined'
          : true,
      ),
  handler: (argv) =>
    run(async () => {
      await runPlan(
        workflowDeps(await prepareEndpoint(process.env, cliOptionsOf(argv))),
        argv['plan'] as string,
        {
          dryRun: argv['dry-run'] as boolean,
          expect: argv['expect'] as string | undefined,
        },
      );
    }),
};

// 【補足】`qwen batch collect <task-id>`: バッチの状態を照合し、完了していれば結果ファイルを
// ダウンロード・検証して出力先に書き出す。--wait なら完了までポーリングする。
const collectWorkflowCommand: CommandModule = {
  command: 'collect <task-id>',
  describe:
    'Collect a workflow task: reconcile, download, validate, and deliver results',
  builder: (yargs) =>
    yargs
      .positional('task-id', {
        describe: 'Task id printed by `qwen batch run`',
        type: 'string',
        demandOption: true,
      })
      .option('wait', {
        describe:
          'Poll (over HTTP, holding no lock) until the batch settles, then collect',
        type: 'boolean',
        default: false,
      })
      .option('timeout', {
        describe:
          'Seconds to wait with --wait before giving up (default: none)',
        type: 'number',
      })
      .check((argv) =>
        argv['timeout'] === undefined ||
        (Number.isFinite(argv['timeout']) && (argv['timeout'] as number) > 0)
          ? true
          : '--timeout must be a positive number of seconds',
      ),
  handler: (argv) =>
    run(async () => {
      await collectTask(
        workflowDeps(await prepareEndpoint(process.env, cliOptionsOf(argv))),
        argv['task-id'] as string,
        {
          wait: argv['wait'] as boolean,
          timeoutSeconds: argv['timeout'] as number | undefined,
        },
      );
    }),
};

// 【補足】`qwen batch retry <task-id>`: 失敗した項目だけを再送する。出力トークン上限で
// 切り詰められた項目は、--max-output-tokens で上限を上げない限り再送しない（同じ結果になるため）。
const retryWorkflowCommand: CommandModule = {
  command: 'retry <task-id>',
  describe: 'Resubmit only the failed items of a workflow task',
  builder: (yargs) =>
    yargs
      .positional('task-id', {
        describe: 'Task id',
        type: 'string',
        demandOption: true,
      })
      .option('max-output-tokens', {
        describe:
          'Output limit for the new attempt; required to resend items that were truncated',
        type: 'number',
      })
      .check((argv) =>
        argv['max-output-tokens'] === undefined ||
        (Number.isInteger(argv['max-output-tokens']) &&
          (argv['max-output-tokens'] as number) > 0)
          ? true
          : '--max-output-tokens must be a positive integer',
      ),
  handler: (argv) =>
    run(async () => {
      await retryTask(
        workflowDeps(await prepareEndpoint(process.env, cliOptionsOf(argv))),
        argv['task-id'] as string,
        { maxOutputTokens: argv['max-output-tokens'] as number | undefined },
      );
    }),
};

// 【補足】`qwen batch clean <task-id>`: ローカルのタスク記録を削除する。プロバイダー側のバッチは
// 取り消さない。実行中の可能性がある場合は --force が無い限り拒否する（結果を回収できなくなるため）。
const cleanWorkflowCommand: CommandModule = {
  command: 'clean <task-id>',
  describe:
    "Delete a workflow task's local record (cancels nothing; refuses while a batch may be running)",
  builder: (yargs) =>
    yargs
      .positional('task-id', {
        describe: 'Task id',
        type: 'string',
        demandOption: true,
      })
      .option('force', {
        describe:
          'Delete even if a batch may still be running or uncollected (it is not cancelled)',
        type: 'boolean',
        default: false,
      }),
  // Local only: no endpoint or credentials needed.
  // ローカルで完結するため、エンドポイントも認証情報も不要。
  handler: (argv) =>
    run(async () => {
      await cleanTask(
        {
          env: process.env,
          out: writeStdoutLine,
          err: writeStderrLine,
          lockWaitMs: LOCK_WAIT_MS,
        },
        argv['task-id'] as string,
        { force: argv['force'] as boolean },
      );
    }),
};

// 【補足】`qwen batch check`: 課金される要求を送らずに、認証情報と Batch ルートの到達性、
// run 時に固定される設定を確認する（事前チェック用）。
const checkWorkflowCommand: CommandModule = {
  command: 'check',
  describe:
    'Verify credentials and the Batch route, and show the settings a run would freeze (no billed request)',
  builder: (yargs) => yargs,
  handler: (argv) =>
    run(async () => {
      await checkReadiness(
        workflowDeps(await prepareEndpoint(process.env, cliOptionsOf(argv))),
      );
    }),
};

// 【補足】`qwen batch cancel <task-id>`: 実行中のバッチを取り消す。既に完了した要求分は課金される。
const cancelWorkflowCommand: CommandModule = {
  command: 'cancel <task-id>',
  describe:
    "Cancel a workflow task's active batch (already-completed requests are still billed)",
  builder: (yargs) =>
    yargs.positional('task-id', {
      describe: 'Task id',
      type: 'string',
      demandOption: true,
    }),
  handler: (argv) =>
    run(async () => {
      await cancelTask(
        workflowDeps(await prepareEndpoint(process.env, cliOptionsOf(argv))),
        argv['task-id'] as string,
      );
    }),
};

// 【補足】`qwen batch list`: 記録済みのすべてのタスクを、所属プロジェクトとともに一覧表示する。
// ネットワークを使わないため prepareEndpoint を呼ばない。
export const listWorkflowCommand: CommandModule = {
  command: 'list',
  describe: 'List all recorded workflow tasks with their project',
  builder: (yargs) => yargs,
  // Local only: no endpoint or credentials needed.
  // ローカルで完結するため、エンドポイントも認証情報も不要。
  handler: () =>
    run(async () => {
      // stdout is the result, and an unreadable record now writes to stderr
      // too, so a reader that leaves (`batch list | head -1`) must not turn a
      // completed listing into a crash-class exit.
      // 標準出力には結果を出し、読み取れない記録は標準エラーにも出す。
      // batch list | head -1 などで読み手が先に終了しただけでは、完了した一覧取得を異常終了にしない。
      ignoreBrokenPipe();
      await listTasks({
        env: process.env,
        out: writeStdoutLine,
        err: writeStderrLine,
      });
    }),
};

// 【補足】`qwen batch` の親コマンド。register-top-level-commands.ts から遅延 import で登録される。
export const batchCommand: CommandModule = {
  ...commandMetadata.batch,
  builder: (yargs: Argv) =>
    yargs
      .command(runWorkflowCommand)
      .command(collectWorkflowCommand)
      .command(retryWorkflowCommand)
      .command(cancelWorkflowCommand)
      .command(listWorkflowCommand)
      .command(checkWorkflowCommand)
      .command(cleanWorkflowCommand)
      .demandCommand(1, 'You need at least one command before continuing.')
      .version(false),
  handler: () => {},
};
