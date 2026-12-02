/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview The `claude` program adapter: one Claude Code process per
 * turn, in `-p` stream-json mode, resumed with `--resume <session_id>`.
 *
 * Follows Multica's claude backend (server/pkg/agent/claude.go) for the
 * process shape, event mapping, resume-rejection detection and cancel
 * sequence, with one deliberate difference: Multica runs with
 * `--permission-mode bypassPermissions` and answers every `control_request`
 * with allow. Here permissions are NOT bypassed: the CLI runs in its default
 * mode with `--permission-prompt-tool stdio`, and each `can_use_tool`
 * request is relayed to the person through `awaitPermission`.
 * Because Claude does not run with bypass, Multica's root/sudo preflight
 * (`IS_SANDBOX=1`) does not apply.
 *
 * Approval contract: `--permission-mode default` asks for every edit and
 * every Bash command unless the user's own Claude settings
 * (`permissions.allow` in their settings.json, or the project's) already
 * allow it; an allowed tool runs without a question in the session, as it
 * would in their terminal. Read-only tools (Read, Grep, Glob) do not ask by
 * default.
 *
 * 日本語
 * `claude` プログラム用アダプター: ターンごとに Claude Code のプロセスを 1 つ起動し、
 * `-p` の stream-json モードで動かし、`--resume <session_id>` でセッションを再開する。
 *
 * プロセスの形、イベントの対応付け、再開拒否の検出、キャンセル手順は Multica の
 * claude バックエンド（server/pkg/agent/claude.go）に倣うが、意図的な違いが 1 つある:
 * Multica は `--permission-mode bypassPermissions` で動かし、すべての `control_request` に
 * allow で答える。ここでは権限を迂回しない: CLI は既定モードで `--permission-prompt-tool stdio`
 * を付けて動かし、各 `can_use_tool` リクエストを `awaitPermission` 経由で人間に中継する。
 * Claude を bypass で動かさないので、Multica の root/sudo 事前チェック（`IS_SANDBOX=1`）は該当しない。
 *
 * 承認の約束事: `--permission-mode default` は、ユーザー自身の Claude 設定（settings.json や
 * プロジェクトの `permissions.allow`）で既に許可されていない限り、すべての編集とすべての
 * Bash コマンドについて確認を求める。許可済みのツールは、ユーザーの端末で動かすときと同じく
 * セッション内で確認無しに実行される。読み取り専用ツール（Read, Grep, Glob）は既定では確認しない。
 */

// 【補足】このファイルの役割: セッションエージェントのプログラム 'claude' を実行するアダプター。
// - 生成元: ./index.ts の getAdapter('claude') が createClaudeCliAdapter() を呼ぶ。
// - 1 ターン（runTurn）の流れ:
//   1. session_send 用 MCP サーバーが指定されていれば、一時ディレクトリに mcp-config.json を書く。
//   2. attempt() で claude CLI を起動し、stdin にユーザーターンを 1 行の JSON で書き込む。
//   3. stdout の JSON Lines（system / assistant / user / result / control_request 等）を
//      AgentAdapterEvent（text_delta, step, permission_request など）に変換して onEvent で通知する。
//   4. 権限確認（can_use_tool）は awaitPermission で人間に聞き、control_response で claude に返す。
//   5. result 行で終了。再開（--resume）が拒否されたら、ツール未実行なら新規セッションで 1 回だけやり直す。
// - 下回りのプロセス操作は ./agent-process.ts、テストは ./claude-cli.test.ts。

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AgentAdapter,
  AgentAdapterTurnInput,
  AgentAdapterTurnResult,
  SessionAgentPermissionPrompt,
  SessionAgentStep,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import {
  previewJson,
  readJsonLines,
  scrubAgentEnv,
  spawnAgentProcess,
  TailBuffer,
  terminateAgentProcess,
  waitForExit,
  type AgentProcess,
  type AgentSpawn,
} from './agent-process.js';

/** Env var naming the claude executable (also read by the program probe). （claude 実行ファイルを指定する環境変数名。プログラムプローブも読む。） */
export const CLAUDE_PATH_ENV = 'QWEN_AGENT_CLAUDE_PATH';
/** MCP server name the `session_send` tool is exposed under. （`session_send` ツールを公開する MCP サーバー名。） */
export const SESSION_SEND_MCP_SERVER_NAME = 'qwen-session';
// 【補足】以下は各種のタイムアウトと文字数上限。終了猶予（SIGTERM → SIGKILL）、
// プロセス終了後に stdout を読み切るまでの猶予、権限プロンプトの入力プレビュー長、
// ステップタイトルの要約長と全体長。
const DEFAULT_TERMINATE_GRACE_MS = 5_000;
const STDOUT_DRAIN_GRACE_MS = 2_000;
const MAX_INPUT_PREVIEW_CHARS = 2_000;
const MAX_TITLE_SUMMARY_CHARS = 160;
const MAX_STEP_TITLE_CHARS = 200;

/**
 * Provider messages that positively identify a refused `--resume`
 * (Multica `resumeRejectedPhrases`; the account-binding wordings are kept
 * because they are what forces a fresh session after an account switch).
 *
 * 日本語
 * `--resume` が拒否されたことを確実に示すプロバイダーのメッセージ
 * （Multica の `resumeRejectedPhrases`。アカウント紐付けに関する文言も残しているのは、
 * アカウント切り替え後に新規セッションを強制するのがまさにそれらの文言だからである）。
 * 【補足】'已绑定另外' は中国語で「別のものに紐付け済み」の意。比較は小文字化して部分一致で行う。
 */
const RESUME_REJECTED_PHRASES = [
  'no conversation found',
  'no saved session found',
  '已绑定另外',
  'bound to another account',
  'bound to a different account',
];

/** Claude's structured "context window exhausted" terminal reason. （Claude が返す構造化された「コンテキストウィンドウ枯渇」の終了理由。） */
const PROMPT_TOO_LONG = 'prompt_too_long';

export interface ClaudeCliAdapterOptions {
  /** Path or name of the claude CLI; defaults to `claude` on PATH. （claude CLI のパスまたは名前。既定は PATH 上の `claude`。） */
  executable?: string;
  /** Base environment for the child; defaults to `process.env`. （子プロセスの基になる環境変数。既定は `process.env`。） */
  env?: NodeJS.ProcessEnv;
  /** Test seams. （テスト用の差し込み口。） */
  spawn?: AgentSpawn;
  terminateGraceMs?: number;
}

// 【補足】claude CLI のコマンドライン引数を組み立てる（テストからも直接呼ばれるため export）。
// - `-p`（非対話の print モード）+ 入出力とも stream-json（1 行 1 JSON）。
// - 権限は既定モード + `--permission-prompt-tool stdio`（承認要求を stdout の control_request で受ける）。
// - 再開時は `--resume`、新規時のみ `--append-system-prompt` でペルソナ（instructions）を付ける。
// - session_send 用 MCP 設定があれば `--mcp-config` で追加する。
export function buildClaudeArgs(options: {
  model?: string;
  resumeSessionId?: string;
  instructions?: string;
  mcpConfigPath?: string;
}): string[] {
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--input-format',
    'stream-json',
    '--verbose',
    // TODO(multi-agent): verify against real claude CLI — that `default` mode
    // plus `--permission-prompt-tool stdio` emits `control_request` /
    // `can_use_tool` on stdout for every tool needing approval, and that the
    // allow / deny `control_response` below is honored (session-multi-agent design §9.4). Tools the
    // user's settings already allow never reach us.
    // TODO(multi-agent): 実際の claude CLI で確認する — `default` モードと
    // `--permission-prompt-tool stdio` の組み合わせで、承認が必要なすべてのツールについて
    // stdout に `control_request` / `can_use_tool` が出力されること、そして下の
    // allow / deny の `control_response` が尊重されること（session-multi-agent 設計 §9.4）。
    // ユーザー設定で既に許可されているツールはこちらに届かない。
    '--permission-mode',
    'default',
    '--permission-prompt-tool',
    'stdio',
    // No UI can render Claude's own question tool in -p mode (Multica #2588).
    // -p モードでは Claude 自身の質問ツールを描画できる UI が無いので無効化する（Multica #2588）。
    '--disallowedTools',
    'AskUserQuestion',
  ];
  if (options.model) args.push('--model', options.model);
  if (options.resumeSessionId) {
    args.push('--resume', options.resumeSessionId);
  } else if (options.instructions) {
    // TODO(multi-agent): verify against real claude CLI — the system prompt
    // is rebuilt per process, so a persona appended only on the fresh turn is
    // probably absent on resumed turns. The contract says "applied on a fresh
    // session"; if the persona is lost, pass it on every turn instead.
    // TODO(multi-agent): 実際の claude CLI で確認する — システムプロンプトはプロセスごとに
    // 組み立て直されるので、新規ターンでだけ追加したペルソナは再開ターンでは恐らく消えている。
    // 契約は「新規セッションに適用する」としているが、ペルソナが失われるなら毎ターン渡すようにする。
    args.push('--append-system-prompt', options.instructions);
  }
  if (options.mcpConfigPath) {
    // Adds our server next to the user's own. Multica also passes
    // `--strict-mcp-config` because it REPLACES the user's servers; we do not.
    // TODO(multi-agent): verify against real claude CLI — that a project
    // `.mcp.json` server is not silently dropped or prompted for in -p mode.
    // ユーザー自身の MCP サーバーに並べて、こちらのサーバーを追加する。Multica は
    // `--strict-mcp-config` も渡す（ユーザーのサーバーを置き換える）が、こちらは渡さない。
    // TODO(multi-agent): 実際の claude CLI で確認する — プロジェクトの `.mcp.json` のサーバーが
    // -p モードで黙って落とされたり、確認を求められたりしないこと。
    args.push('--mcp-config', options.mcpConfigPath);
  }
  return args;
}

/** The single stdin line that carries the user turn. （ユーザーターンを運ぶ、stdin へ書く 1 行。） */
export function buildClaudeUserMessage(prompt: string): string {
  return `${JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: prompt }] },
  })}\n`;
}

// 【補足】再開（--resume）が拒否されたかを判定する。条件:
// - 失敗していない、または再開を要求していないなら false。
// - エラーテキスト群に RESUME_REJECTED_PHRASES のいずれかが含まれれば true。
// - それ以外でも、claude が報告したセッション ID（emitted）が要求したものと異なれば true
//   （再開できずに新しいセッションが作られたと判断する）。
export function claudeResumeWasRejected(
  requested: string | undefined,
  emitted: string | undefined,
  failed: boolean,
  texts: readonly string[],
): boolean {
  if (!failed || !requested) return false;
  for (const text of texts) {
    const lower = text.toLowerCase();
    if (RESUME_REJECTED_PHRASES.some((phrase) => lower.includes(phrase))) {
      return true;
    }
  }
  return Boolean(emitted && emitted !== requested);
}

/** One-line summary of a tool input for titles. （タイトル用に、ツール入力を 1 行に要約する。） */
// 【補足】command / file_path / pattern など代表的なキーを優先順に探し、最初に見つかった
// 空でない文字列を、空白を詰めて MAX_TITLE_SUMMARY_CHARS 文字までに切り詰めて返す。
export function summarizeToolInput(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const record = input as Record<string, unknown>;
  for (const key of [
    'command',
    'file_path',
    'path',
    'notebook_path',
    'pattern',
    'url',
    'query',
    'description',
  ]) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      const line = value.trim().replace(/\s+/g, ' ');
      return line.length > MAX_TITLE_SUMMARY_CHARS
        ? `${line.slice(0, MAX_TITLE_SUMMARY_CHARS)}…`
        : line;
    }
  }
  return '';
}

function toolTitle(name: string, input: unknown): string {
  const summary = summarizeToolInput(input);
  return (summary ? `${name}: ${summary}` : name).slice(
    0,
    MAX_STEP_TITLE_CHARS,
  );
}

/**
 * Forces `run_in_background: true` to false (Multica: managed runs are
 * foreground).
 * TODO(multi-agent): verify against real claude CLI — a tool the user's
 * settings already allow never reaches `can_use_tool`, so its background
 * flag cannot be rewritten here; the process ends at `result` regardless.
 *
 * 日本語
 * `run_in_background: true` を強制的に false にする（Multica: 管理下の実行はフォアグラウンド）。
 * TODO(multi-agent): 実際の claude CLI で確認する — ユーザー設定で既に許可されたツールは
 * `can_use_tool` に届かないので、そのバックグラウンドフラグはここでは書き換えられない。
 * いずれにせよプロセスは `result` で終了する。
 */
function forceForeground(
  input: Record<string, unknown>,
): Record<string, unknown> {
  return input['run_in_background'] === true
    ? { ...input, run_in_background: false }
    : input;
}

// No "always": claude would need `updatedPermissions` for that (unverified,
// see below), so the option would act as allow once under another name.
// 「常に許可」は用意しない: claude でそれを実現するには `updatedPermissions` が必要で
// （未検証。下記参照）、名前が違うだけの「今回のみ許可」になってしまうため。
const PERMISSION_OPTIONS: SessionAgentPermissionPrompt['options'] = [
  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
  { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
];

// TODO(multi-agent): model-facing text — needs eval before release
// TODO(multi-agent): モデルに見せる文言 — リリース前に評価が必要。
// 【補足】ユーザーが拒否したとき claude（モデル）に返す deny メッセージ。
const DENIED_MESSAGE = 'The user denied this tool call.';
// TODO(multi-agent): model-facing text — needs eval before release
// TODO(multi-agent): モデルに見せる文言 — リリース前に評価が必要。
// 【補足】ユーザーが答える前にランが終わった（awaitPermission が reject された）ときの deny メッセージ。
const RUN_ENDED_MESSAGE =
  'The run ended before the user answered this permission request.';

// 【補足】以下 3 つは claude の stream-json 出力の 1 行分の構造（必要なフィールドだけ）。
// すべて省略可能（`?:`）にしているのは、外部プロセスの出力を信用せず欠落に耐えるため。
// - ClaudeContentBlock: message.content 配列の要素（text / thinking / tool_use / tool_result）。
// - ClaudeUsage: トークン使用量。
// - ClaudeLine: 1 行のトップレベル（type で system / assistant / user / result / control_request を区別）。
interface ClaudeContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  is_error?: boolean;
}

interface ClaudeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

interface ClaudeLine {
  type?: string;
  subtype?: string;
  session_id?: string;
  message?: { content?: ClaudeContentBlock[] | string };
  result?: string;
  is_error?: boolean;
  terminal_reason?: string;
  usage?: ClaudeUsage;
  request_id?: string;
  request?: {
    subtype?: string;
    tool_name?: string;
    input?: unknown;
  };
}

// 【補足】入力・出力・キャッシュ読み込み・キャッシュ作成のトークン数を合計する。
// 0 以下なら undefined（使用量不明）として扱う。
export function claudeUsageTotal(
  usage: ClaudeUsage | undefined,
): number | undefined {
  if (!usage) return undefined;
  // TODO(multi-agent): verify against real claude CLI — whether `modelUsage`
  // (per model, includes sub-agents) should be preferred over `usage`.
  // TODO(multi-agent): 実際の claude CLI で確認する — `usage` より `modelUsage`
  // （モデルごと、サブエージェントを含む）を優先すべきかどうか。
  const total =
    (usage.input_tokens ?? 0) +
    (usage.output_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0);
  return total > 0 ? total : undefined;
}

// 【補足】attempt()（claude プロセス 1 回分の実行）の結果。toolUses は「ツールが 1 回でも
// 動いたか」を判定するために使い、動いていれば新規セッションでのやり直しをしない（副作用の二重実行防止）。
interface AttemptOutcome {
  result: AgentAdapterTurnResult;
  /** The requested resume was refused (or the session is saturated). （要求した再開が拒否された、またはセッションが飽和した。） */
  retireSession: boolean;
  toolUses: number;
}

// 【補足】claude アダプターを生成する。オプションは既定値で補完される
// （`||` は空文字も既定値に置き換え、`??` は null/undefined のみ置き換える点に注意）。
export function createClaudeCliAdapter(
  options: ClaudeCliAdapterOptions = {},
): AgentAdapter {
  const executable = options.executable || 'claude';
  const baseEnv = options.env ?? process.env;
  const spawnProcess = options.spawn ?? spawnAgentProcess;
  const graceMs = options.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS;

  // 【補足】claude プロセスを 1 回起動してターンを実行する内部関数。resumeSessionId が
  // undefined なら新規セッション。起動失敗や異常終了も例外ではなく AttemptOutcome として返す。
  const attempt = async (
    input: AgentAdapterTurnInput,
    resumeSessionId: string | undefined,
    mcpConfigPath: string | undefined,
  ): Promise<AttemptOutcome> => {
    const args = buildClaudeArgs({
      model: input.model,
      resumeSessionId,
      instructions: input.instructions,
      mcpConfigPath,
    });
    let child: AgentProcess;
    try {
      child = spawnProcess(executable, args, {
        cwd: input.cwd,
        env: scrubAgentEnv(baseEnv),
      });
    } catch (error) {
      return {
        result: {
          status: 'failed',
          outputText: '',
          error: `Could not start claude (${executable}): ${(error as Error).message}`,
        },
        retireSession: false,
        toolUses: 0,
      };
    }

    // Assigned from callbacks: typed initializers keep TypeScript from
    // narrowing these to their initial value in the code after the awaits.
    // コールバック内で代入される変数: 型付きの初期化子（`undefined as Error | undefined` の形）に
    // しておくと、TypeScript が await 以降のコードでこれらを初期値の型に絞り込む（narrowing）のを防げる。
    // 【補足】`let x: T | undefined = undefined` と書くと、制御フロー解析で「この時点では undefined」と
    // 推論され、コールバックで書き換わる可能性を無視した型エラーになることがあるための回避策。
    let spawnError = undefined as Error | undefined;
    const exited = new Promise<void>((resolve) => {
      child.on('error', (error) => {
        spawnError = error;
        resolve();
      });
      void waitForExit(child).then(resolve);
    });

    const stderr = new TailBuffer();
    child.stderr?.on('data', (chunk: Buffer) => stderr.append(chunk));
    child.stdin?.on('error', () => {
      // EPIPE after the child exits; the exit path reports the failure.
      // 子プロセス終了後の EPIPE（壊れたパイプへの書き込み）は無視する。失敗は終了処理側が報告する。
    });

    let sessionId = undefined as string | undefined;
    let lastAssistantText = '';
    let resultText = undefined as string | undefined;
    let sawResult = false as boolean;
    let resultIsError = false as boolean;
    let terminalReason = undefined as string | undefined;
    let totalTokens = undefined as number | undefined;
    let toolUses = 0;
    const steps = new Map<string, SessionAgentStep>();
    /** Unanswered can_use_tool requests → withdraws the wait for one. （未回答の can_use_tool リクエスト → その待機を取り下げる関数。） */
    const openPermissions = new Map<string, () => void>();
    /**
     * One permission is put to the person at a time: the orchestrator keeps
     * one pending prompt per run, so a second concurrent request would be
     * unanswerable. Later requests wait here, unannounced.
     * TODO(multi-agent): verify against real claude CLI — whether it issues
     * can_use_tool requests concurrently (parallel tool_use blocks).
     *
     * 日本語
     * 人間に問い合わせる権限確認は一度に 1 つだけ: オーケストレーターはランごとに保留中の
     * プロンプトを 1 つしか持たないので、同時に 2 つ目のリクエストが来ても答えようがない。
     * 後続のリクエストは告知されないままここで待つ。
     * TODO(multi-agent): 実際の claude CLI で確認する — can_use_tool リクエストを
     * 同時に発行するか（並列の tool_use ブロック）。
     *
     * 【補足】Promise を `.then()` で数珠つなぎにすることで、権限確認を直列化している
     * （簡易的な非同期キュー/ミューテックス）。
     */
    let permissionChain: Promise<void> = Promise.resolve();
    const withdrawAllPermissions = () => {
      for (const withdraw of openPermissions.values()) withdraw();
      openPermissions.clear();
    };

    // 【補足】stdin に 1 行の JSON を書き込む。既に閉じている/破棄済みなら黙って何もしない。
    const send = (payload: unknown) => {
      const stdin = child.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) return;
      stdin.write(`${JSON.stringify(payload)}\n`);
    };
    const closeStdin = () => {
      try {
        child.stdin?.end();
      } catch {
        // Already closed.
        // 既に閉じている。
      }
    };

    // 【補足】ツール実行の進捗（ステップ）を記録して通知する。steps はツール結果の受信時に
    // 同じ ID のタイトルを引き継ぐために使う。
    const emitStep = (step: SessionAgentStep) => {
      steps.set(step.id, step);
      input.onEvent({ type: 'step', step });
    };

    // 【補足】claude からの control_request を処理する。
    // 1. can_use_tool 以外は未対応として error 応答を返す（allow で答えることは決してしない）。
    // 2. can_use_tool なら権限プロンプトを作り、permissionChain に連結して順番待ちさせる。
    // 3. 順番が来たら permission_request イベントを出し、awaitPermission（人間の回答）と
    //    withdrawn（取り下げ）を Promise.race で競争させる。
    // 4. 取り下げられていなければ control_response（allow/deny）を claude に送り、permission_resolved を通知。
    const handleControlRequest = (line: ClaudeLine) => {
      const requestId = line.request_id;
      if (!requestId) return;
      const request = line.request ?? {};
      if (request.subtype !== 'can_use_tool') {
        // Never answer an unknown request with allow.
        // TODO(multi-agent): verify against real claude CLI — the error
        // `control_response` shape.
        // 未知のリクエストに allow で答えてはならない。
        // TODO(multi-agent): 実際の claude CLI で確認する — エラー時の `control_response` の形。
        send({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: requestId,
            error: `Unsupported control request: ${request.subtype ?? 'unknown'}`,
          },
        });
        return;
      }
      const toolName = request.tool_name ?? 'tool';
      const toolInput =
        request.input && typeof request.input === 'object'
          ? (request.input as Record<string, unknown>)
          : {};
      // What runs if allowed: the person approves this input, not the one
      // claude asked with (a background flag is forced off before showing).
      // 許可された場合に実行されるのはこちら: 人間が承認するのは claude が要求した入力ではなく
      // この入力である（バックグラウンドフラグは表示前に強制的にオフにする）。
      // 【補足】allow 応答の updatedInput にこの executedInput を渡すことで、承認内容と実行内容を一致させる。
      const executedInput = forceForeground(toolInput);
      const inputPreview = previewJson(executedInput, MAX_INPUT_PREVIEW_CHARS);
      const prompt: SessionAgentPermissionPrompt = {
        requestId,
        title: toolTitle(toolName, executedInput),
        toolName,
        ...(inputPreview ? { inputPreview } : {}),
        options: PERMISSION_OPTIONS,
      };
      // 【補足】`let x!: T` は確定代入アサーション（definite assignment assertion）。
      // 直後の Promise コンストラクター内で同期的に代入されることをコンパイラーに伝える。
      let withdraw!: () => void;
      const withdrawn = new Promise<'withdrawn'>((resolve) => {
        withdraw = () => resolve('withdrawn');
      });
      openPermissions.set(requestId, withdraw);
      permissionChain = permissionChain
        .then(async () => {
          if (!openPermissions.has(requestId)) return;
          input.onEvent({ type: 'permission_request', prompt });
          const decision = await Promise.race([
            withdrawn,
            input.awaitPermission(prompt).then(
              (optionId) => {
                if (optionId === 'allow_once' || optionId === 'allow_always') {
                  // TODO(multi-agent): verify against real claude CLI — mapping
                  // allow_always to `updatedPermissions` (from the request's
                  // `permission_suggestions`) so Claude stops asking; today it
                  // is treated as allow once.
                  // TODO(multi-agent): 実際の claude CLI で確認する — allow_always を
                  // （リクエストの `permission_suggestions` から作った）`updatedPermissions` に
                  // 対応付けて Claude が聞かなくなるようにすること。現状は「今回のみ許可」として扱う。
                  return {
                    behavior: 'allow',
                    updatedInput: executedInput,
                  };
                }
                return { behavior: 'deny', message: DENIED_MESSAGE };
              },
              () => ({ behavior: 'deny', message: RUN_ENDED_MESSAGE }),
            ),
          ]);
          if (decision === 'withdrawn' || !openPermissions.delete(requestId)) {
            return;
          }
          send({
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: requestId,
              response: decision,
            },
          });
          input.onEvent({ type: 'permission_resolved', requestId });
        })
        .catch(() => {
          // Keep the chain alive for later requests.
          // 後続のリクエストのためにチェーンを生かしておく（例外でチェーンが reject 状態にならないようにする）。
        });
    };

    // 【補足】stdout の 1 行を解釈し、type ごとに処理を振り分ける。
    // - system: セッション ID を得たら native_session イベントで通知（次ターンの再開に使う）。
    // - assistant: text → text_delta、thinking → thought_delta、tool_use → running ステップ。
    // - user: tool_result → ステップを completed / failed に更新。
    // - result: ターン終了。結果テキスト・エラー有無・終了理由・トークン数を記録し stdin を閉じる。
    // - control_request / control_cancel_request: 権限確認の開始 / 取り下げ。
    const handleLine = (raw: string) => {
      let line: ClaudeLine;
      try {
        line = JSON.parse(raw) as ClaudeLine;
      } catch {
        return; // Banner or other non-JSON output. （バナーなど JSON でない出力は無視する。）
      }
      switch (line.type) {
        case 'system':
          if (line.session_id && line.session_id !== sessionId) {
            sessionId = line.session_id;
            input.onEvent({
              type: 'native_session',
              nativeSessionId: sessionId,
            });
          }
          break;
        case 'assistant': {
          const content = line.message?.content;
          if (!Array.isArray(content)) break;
          let text = '';
          for (const block of content) {
            if (block.type === 'text' && block.text) {
              text += block.text;
              // stream-json without partial messages has no deltas: the
              // whole block is one delta.
              // 部分メッセージ無しの stream-json には差分（delta）が無いので、ブロック全体を 1 つの差分とする。
              input.onEvent({ type: 'text_delta', text: block.text });
            } else if (block.type === 'thinking') {
              const thought = block.thinking ?? block.text;
              if (thought)
                input.onEvent({ type: 'thought_delta', text: thought });
            } else if (block.type === 'tool_use' && block.id) {
              toolUses += 1;
              emitStep({
                id: block.id,
                title: toolTitle(block.name ?? 'tool', block.input),
                status: 'running',
              });
            }
          }
          if (text) lastAssistantText = text;
          break;
        }
        case 'user': {
          const content = line.message?.content;
          if (!Array.isArray(content)) break;
          for (const block of content) {
            if (block.type !== 'tool_result' || !block.tool_use_id) continue;
            const previous = steps.get(block.tool_use_id);
            emitStep({
              id: block.tool_use_id,
              title: previous?.title ?? 'tool',
              status: block.is_error ? 'failed' : 'completed',
            });
          }
          break;
        }
        case 'result':
          sawResult = true;
          resultText = line.result;
          resultIsError = line.is_error === true;
          terminalReason = line.terminal_reason;
          if (line.session_id) sessionId = line.session_id;
          totalTokens = claudeUsageTotal(line.usage) ?? totalTokens;
          if (totalTokens !== undefined) {
            input.onEvent({ type: 'usage', totalTokens });
          }
          closeStdin();
          break;
        case 'control_request':
          handleControlRequest(line);
          break;
        case 'control_cancel_request': {
          // TODO(multi-agent): verify against real claude CLI — whether it
          // withdraws a pending can_use_tool this way.
          // TODO(multi-agent): 実際の claude CLI で確認する — 保留中の can_use_tool を
          // この方法で取り下げるかどうか。
          const requestId = line.request_id;
          const withdraw = requestId
            ? openPermissions.get(requestId)
            : undefined;
          if (requestId && withdraw) {
            openPermissions.delete(requestId);
            withdraw();
            input.onEvent({ type: 'permission_resolved', requestId });
          }
          break;
        }
        default:
          break;
      }
    };

    const reading = child.stdout
      ? readJsonLines(child.stdout, handleLine).catch(() => {
          // An oversized line ends the read; the exit path reports it.
          // 長すぎる行で読み込みは終わる。終了処理側がそれを報告する。
        })
      : Promise.resolve();

    // Written from its own task, after the reader is attached: with
    // --verbose the CLI writes a banner before reading stdin, and a writer
    // that blocks the reader deadlocks (Multica claude.go). stdin then stays
    // open for control_response lines until `result` arrives.
    // 読み取り側を接続した後に、別タスク（setImmediate）から書き込む: --verbose では CLI が
    // stdin を読む前にバナーを書くため、読み取りを妨げる書き込み側があるとデッドロックする
    // （Multica の claude.go）。その後 stdin は `result` が届くまで control_response 用に開いたままにする。
    setImmediate(() => {
      const stdin = child.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) return;
      // A fresh session after a refused resume holds none of the history
      // the delta assumes: it gets the conversation from the start.
      // 再開拒否後の新規セッションは、差分（delta）が前提とする履歴を何も持っていない:
      // そのため会話を最初から渡す（freshPrompt）。
      stdin.write(
        buildClaudeUserMessage(
          resumeSessionId ? input.prompt : (input.freshPrompt ?? input.prompt),
        ),
      );
    });

    // 【補足】中断シグナル（AbortSignal）が発火したら、プロセスグループを SIGTERM → SIGKILL で止める。
    // 既に中断済みなら即座に実行する。`{ once: true }` でリスナーは 1 回で自動解除される。
    let aborted = false as boolean;
    const onAbort = () => {
      aborted = true;
      void terminateAgentProcess(child, graceMs);
    };
    if (input.signal.aborted) onAbort();
    else input.signal.addEventListener('abort', onAbort, { once: true });

    await exited;
    // A descendant that inherited stdout (a background shell) can hold it
    // open after claude exits; stop reading after a short grace.
    // stdout を継承した子孫プロセス（バックグラウンドのシェル）が、claude 終了後も stdout を
    // 開いたままにすることがある。短い猶予の後に読み込みをやめる。
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      reading,
      new Promise<void>((resolve) => {
        graceTimer = setTimeout(resolve, STDOUT_DRAIN_GRACE_MS);
        graceTimer.unref?.();
      }),
    ]);
    if (graceTimer) clearTimeout(graceTimer);
    child.stdout?.destroy();
    await reading;
    input.signal.removeEventListener('abort', onAbort);
    withdrawAllPermissions();

    // 【補足】ここから結果の組み立て。優先順位: 中断 → 起動エラー → result 無し / コンテキスト枯渇 /
    // エラー結果 → 成功。成功時の出力テキストは result 行のテキストを優先し、空なら最後の
    // assistant テキストを使う（失敗・中断時は最後の assistant テキスト）。
    const stderrTail = stderr.toString().trim();
    const fallbackText = resultText?.trim() ? resultText : lastAssistantText;
    const withSession = (
      result: AgentAdapterTurnResult,
    ): AgentAdapterTurnResult => ({
      ...result,
      ...(sessionId ? { nativeSessionId: sessionId } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
    });

    if (aborted) {
      return {
        result: withSession({
          status: 'cancelled',
          outputText: lastAssistantText,
        }),
        retireSession: false,
        toolUses,
      };
    }
    if (spawnError) {
      return {
        result: {
          status: 'failed',
          outputText: '',
          error: `Could not start claude (${executable}): ${spawnError.message}`,
        },
        retireSession: false,
        toolUses,
      };
    }

    let failure: string | undefined;
    let overflow = false;
    if (!sawResult) {
      failure = `claude exited without a result${
        child.exitCode !== null ? ` (exit code ${child.exitCode})` : ''
      }.`;
    } else if (terminalReason === PROMPT_TOO_LONG) {
      // Arrives with is_error false as often as true (Multica GH #6402).
      // is_error が false で届くことも true で届くことも同じくらいある（Multica GH #6402）。
      overflow = true;
      failure =
        "claude ended the turn with terminal_reason=prompt_too_long: the session's context window is exhausted.";
    } else if (resultIsError) {
      failure = resultText?.trim() || 'claude reported an error.';
    }

    if (failure === undefined) {
      return {
        result: withSession({ status: 'completed', outputText: fallbackText }),
        retireSession: false,
        toolUses,
      };
    }
    const error = stderrTail
      ? `${failure}\n${stderrTail.slice(-2_000)}`
      : failure;
    const rejected = claudeResumeWasRejected(resumeSessionId, sessionId, true, [
      failure,
      stderrTail,
    ]);
    // 【補足】セッションを破棄（retire）する条件: 再開が拒否された、または再開したセッションの
    // コンテキストが枯渇した（このまま再開し続けても失敗するだけなので新規に切り替える）。
    const retire = rejected || (overflow && Boolean(resumeSessionId));
    return {
      result: {
        status: 'failed',
        outputText: lastAssistantText,
        error,
        // A rejected session must not be persisted as the resume pointer.
        // 拒否されたセッションを再開先として保存してはならない。
        ...(sessionId && !rejected ? { nativeSessionId: sessionId } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
      },
      retireSession: retire,
      toolUses,
    };
  };

  return {
    program: 'claude',
    // 【補足】AgentAdapter.runTurn の実装。オーケストレーター（ローカル）または
    // agent-host-client.ts（リモート Host）から 1 ターンごとに呼ばれる。
    async runTurn(
      input: AgentAdapterTurnInput,
    ): Promise<AgentAdapterTurnResult> {
      let mcpDir: string | undefined;
      let mcpConfigPath: string | undefined;
      try {
        if (input.sessionSendServer) {
          // 【補足】session_send 用 MCP サーバーの設定ファイルを一時ディレクトリに作る。
          // トークン等を含み得るので mode 0o600（所有者のみ読み書き可）で書き、finally で削除する。
          mcpDir = await mkdtemp(join(tmpdir(), 'qwen-agent-mcp-'));
          mcpConfigPath = join(mcpDir, 'mcp-config.json');
          const server = input.sessionSendServer;
          await writeFile(
            mcpConfigPath,
            JSON.stringify({
              mcpServers: {
                [SESSION_SEND_MCP_SERVER_NAME]: {
                  command: server.command,
                  args: server.args,
                  ...(server.env ? { env: server.env } : {}),
                },
              },
            }),
            { mode: 0o600 },
          );
        }
        const first = await attempt(
          input,
          input.nativeSessionId,
          mcpConfigPath,
        );
        if (
          !first.retireSession ||
          input.signal.aborted ||
          first.toolUses > 0
        ) {
          return {
            ...first.result,
            ...(first.retireSession ? { resumeRejected: true } : {}),
          };
        }
        // The resume was refused (or the session is saturated) before any
        // tool ran: start over in a fresh session, as Multica does.
        // TODO(multi-agent): the contract cannot retire a native session
        // whose failed turn already ran tools; the next turn retries the
        // resume, fails fast without tools, and lands here.
        // ツールが一切動く前に再開が拒否された（またはセッションが飽和した）: Multica と同様に
        // 新規セッションでやり直す。
        // TODO(multi-agent): 失敗したターンで既にツールが動いたネイティブセッションは、契約上
        // 破棄できない。次のターンで再開を再試行し、ツール無しで即座に失敗してここに来る。
        const second = await attempt(input, undefined, mcpConfigPath);
        return { ...second.result, resumeRejected: true };
      } catch (error) {
        return {
          status: 'failed',
          outputText: '',
          error: (error as Error).message,
        };
      } finally {
        if (mcpDir)
          await rm(mcpDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}
