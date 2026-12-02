/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview The `codex` program adapter: one `codex app-server --listen
 * stdio://` process per turn, JSON-RPC 2.0 over stdio, resuming the agent's
 * thread with `thread/resume`.
 *
 * Follows Multica's codex backend (server/pkg/agent/codex.go): handshake,
 * resume-then-start fallback, the current-turn notification gate, thread
 * filtering, the final-answer deliverable and the timeouts. One deliberate
 * difference: Multica auto-accepts every approval request. Here each approval
 * request's JSON-RPC id is held open until the person answers through
 * `awaitPermission`, and `approvalPolicy` is set to `on-request` explicitly so
 * a user config of `never` cannot skip the question (Multica
 * execenv/codex_sandbox.go explains how `never` bypasses the approver).
 *
 * Approval contract (product decision, acceptance row 2.5): the thread runs
 * in codex's `read-only` sandbox. Every file change, and every command that
 * needs to leave that sandbox (a write, network, an escalation), asks the
 * person in the session. Read-only commands that the sandbox allows (`ls`,
 * `cat`, `rg`, ...) run without asking; that is codex's `on-request`
 * behaviour, not every command asking.
 *
 * There are no text deltas: each finished `agentMessage` is emitted whole.
 *
 * 日本語
 * `codex` プログラム用アダプター: ターンごとに `codex app-server --listen stdio://` の
 * プロセスを 1 つ起動し、stdio 上の JSON-RPC 2.0 で通信し、エージェントのスレッドを
 * `thread/resume` で再開する。
 *
 * Multica の codex バックエンド（server/pkg/agent/codex.go）に倣う: ハンドシェイク、
 * 「再開を試してダメなら新規開始」のフォールバック、現在ターンの通知ゲート、スレッドでの絞り込み、
 * 最終回答を成果物とすること、各種タイムアウト。意図的な違いが 1 つある: Multica はすべての
 * 承認リクエストを自動で受け入れる。ここでは各承認リクエストの JSON-RPC id を、人間が
 * `awaitPermission` で答えるまで保留し、さらに `approvalPolicy` を明示的に `on-request` に
 * 設定して、ユーザー設定が `never` でも確認を飛ばせないようにする（`never` が承認者を
 * 迂回する仕組みは Multica の execenv/codex_sandbox.go に説明がある）。
 *
 * 承認の約束事（プロダクト上の決定、受け入れ基準 2.5）: スレッドは codex の `read-only`
 * サンドボックスで動く。すべてのファイル変更と、サンドボックスの外に出る必要があるすべての
 * コマンド（書き込み、ネットワーク、権限昇格）はセッション内で人間に確認する。サンドボックスが
 * 許す読み取り専用コマンド（`ls`, `cat`, `rg` など）は確認無しで動く。これは codex の
 * `on-request` の挙動であり、全コマンドが確認されるわけではない。
 *
 * テキストの差分（delta）は無い: 完了した `agentMessage` をそれぞれ丸ごと出力する。
 */

// 【補足】このファイルの役割: セッションエージェントのプログラム 'codex' を実行するアダプター。
// - 生成元: ./index.ts の getAdapter('codex') が createCodexAppServerAdapter() を呼ぶ。
// - JSON-RPC 2.0 とは: {"jsonrpc":"2.0","id":1,"method":"...","params":{...}} のような
//   リクエスト/レスポンス/通知（id 無し）をやり取りする軽量 RPC 規約。ここでは 1 行 1 メッセージ。
// - 1 ターンの流れ（runTurn → attempt）:
//   1. codex app-server を起動し `initialize` → `initialized` 通知でハンドシェイク。
//   2. nativeSessionId があれば `thread/resume`、拒否されたら `thread/start` で新規スレッド。
//   3. CodexTurnGate を arm してから `turn/start` でユーザー入力を送る。
//   4. 通知（item/started, item/completed, turn/completed など）を AgentAdapterEvent に変換。
//      サーバー発のリクエスト（承認要求）は awaitPermission で人間に聞いて応答する。
//   5. turn/completed かエラー/タイムアウト/中断でターン終了、プロセスを止める。
// - テスト: ./codex-app-server.test.ts。下回りのプロセス操作は ./agent-process.ts。

import type {
  AgentAdapter,
  AgentAdapterTurnInput,
  AgentAdapterTurnResult,
  SessionAgentPermissionPrompt,
  SessionAgentStep,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import {
  DEFAULT_MAX_LINE_BYTES,
  LineTooLongError,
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
import { SESSION_SEND_MCP_SERVER_NAME } from './claude-cli.js';

/** Env var naming the codex executable (also read by the program probe). （codex 実行ファイルを指定する環境変数名。プログラムプローブも読む。） */
export const CODEX_PATH_ENV = 'QWEN_AGENT_CODEX_PATH';

// 【補足】codex とのやり取りの各段階に設けるタイムアウト（ミリ秒）。外部プロセスが
// 応答しないまま固まってもターンが永遠に終わらない事態を防ぐ。
export interface CodexTimeouts {
  /** `initialize` and `turn/start`. （`initialize` と `turn/start` の応答待ち。） */
  handshakeMs: number;
  /** `thread/start` and `thread/resume`. （`thread/start` と `thread/resume` の応答待ち。） */
  threadSetupMs: number;
  /** From `turn/start` until the first item of the turn. （`turn/start` からそのターンの最初のアイテムが届くまで。） */
  firstTurnNoProgressMs: number;
  /** No notification at all for this long ends the turn. （この時間まったく通知が無ければターンを終える。） */
  inactivityMs: number;
  /** SIGTERM → SIGKILL grace when stopping the process. （プロセス停止時の SIGTERM → SIGKILL の猶予。） */
  terminateGraceMs: number;
  /** How long a cancel waits for `turn/interrupt` to settle the turn. （キャンセル時に `turn/interrupt` でターンが落ち着くのを待つ時間。） */
  interruptMs: number;
}

export const DEFAULT_CODEX_TIMEOUTS: CodexTimeouts = {
  handshakeMs: 30_000,
  threadSetupMs: 60_000,
  firstTurnNoProgressMs: 60_000,
  inactivityMs: 10 * 60_000,
  terminateGraceMs: 5_000,
  interruptMs: 5_000,
};

export interface CodexAppServerAdapterOptions {
  /** Path or name of the codex CLI; defaults to `codex` on PATH. （codex CLI のパスまたは名前。既定は PATH 上の `codex`。） */
  executable?: string;
  /** Base environment for the child; defaults to `process.env`. （子プロセスの基になる環境変数。既定は `process.env`。） */
  env?: NodeJS.ProcessEnv;
  /** Test seams. （テスト用の差し込み口。） */
  spawn?: AgentSpawn;
  // 【補足】`Partial<T>` は T の全プロパティを省略可能にした型。指定した項目だけ既定値を上書きする。
  timeouts?: Partial<CodexTimeouts>;
  maxLineBytes?: number;
}

const MAX_INPUT_PREVIEW_CHARS = 2_000;
const MAX_TITLE_CHARS = 200;
// 【補足】JSON-RPC 2.0 の標準エラーコード「メソッドが存在しない」。未対応のサーバー発リクエストへの応答に使う。
const JSON_RPC_METHOD_NOT_FOUND = -32601;

/**
 * `-c` overrides that add the `session_send` server to Codex's MCP servers
 * for this process only.
 * TODO(multi-agent): verify against real codex CLI — that `-c
 * mcp_servers.<name>.*` on `app-server` adds a stdio server, that a hyphen in
 * the name is accepted, and that `env` reaches the server. The token is on
 * argv (visible in `ps`) for the life of the run; it is per run and the
 * endpoint is loopback only. A temporary CODEX_HOME would hide it but loses
 * the user's auth.json and config.
 *
 * 日本語
 * このプロセスに限って `session_send` サーバーを Codex の MCP サーバー群に追加する `-c` 上書き設定。
 * TODO(multi-agent): 実際の codex CLI で確認する — `app-server` に対する `-c
 * mcp_servers.<name>.*` で stdio サーバーが追加されること、名前中のハイフンが受け付けられること、
 * `env` がサーバーに届くこと。トークンはランの間ずっと argv 上にある（`ps` で見える）。ただし
 * トークンはランごとに発行され、エンドポイントはループバック限定である。一時的な CODEX_HOME を使えば
 * 隠せるが、ユーザーの auth.json と設定が失われる。
 *
 * 【補足】生成例: `-c mcp_servers.qwen-session.command="node" -c mcp_servers.qwen-session.args=["..."]`。
 * env のキーは識別子として妥当なものだけを通し、TOML のキー注入を防ぐ。
 */
export function codexMcpOverrides(
  server: NonNullable<AgentAdapterTurnInput['sessionSendServer']>,
): string[] {
  const prefix = `mcp_servers.${SESSION_SEND_MCP_SERVER_NAME}`;
  // JSON strings and string arrays are valid TOML basic strings / arrays.
  // JSON の文字列・文字列配列は、そのまま TOML の基本文字列・配列としても有効である。
  const args = [
    '-c',
    `${prefix}.command=${JSON.stringify(server.command)}`,
    '-c',
    `${prefix}.args=${JSON.stringify(server.args)}`,
  ];
  for (const [key, value] of Object.entries(server.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    args.push('-c', `${prefix}.env.${key}=${JSON.stringify(value)}`);
  }
  return args;
}

// 【補足】codex のコマンドライン引数を組み立てる。stdio で JSON-RPC を待ち受ける app-server モード。
export function buildCodexArgs(
  sessionSendServer?: AgentAdapterTurnInput['sessionSendServer'],
): string[] {
  return [
    'app-server',
    '--listen',
    'stdio://',
    ...(sessionSendServer ? codexMcpOverrides(sessionSendServer) : []),
  ];
}

// 【補足】codex が JSON-RPC のエラーレスポンスを返したことを表す例外。method と code を保持する。
class CodexRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | undefined,
    message: string,
  ) {
    super(
      `${method}: ${message}${code !== undefined ? ` (code=${code})` : ''}`,
    );
    this.name = 'CodexRpcError';
  }
}

/** The process is gone or unreadable; no further request can succeed. （プロセスが消えたか読めない状態。以後のリクエストは成功し得ない。） */
// 【補足】overflow は 1 行の上限超過（LineTooLongError）が原因であることを示す。
class CodexTransportError extends Error {
  constructor(
    message: string,
    readonly overflow = false,
  ) {
    super(message);
    this.name = 'CodexTransportError';
  }
}

type Json = Record<string, unknown>;

// 【補足】以下は外部 JSON を安全に辿るための小さなヘルパー群。
// - asRecord: オブジェクト（配列以外）なら Json として返す。
// - nestedString / nestedNumber: `...keys`（可変長引数。Java の String... に相当）で入れ子のキーを辿り、
//   最終値が期待する型のときだけ返す。途中で欠けていれば undefined。
// - clip: 空白を詰めて max 文字までに切り詰める（タイトル用）。
// - commandText: コマンドが文字列でも配列でも 1 行の文字列にする。
function asRecord(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

function nestedString(value: unknown, ...keys: string[]): string | undefined {
  let current: unknown = value;
  for (const key of keys) {
    const record = asRecord(current);
    if (!record) return undefined;
    current = record[key];
  }
  return typeof current === 'string' ? current : undefined;
}

function nestedNumber(value: unknown, ...keys: string[]): number | undefined {
  let current: unknown = value;
  for (const key of keys) {
    const record = asRecord(current);
    if (!record) return undefined;
    current = record[key];
  }
  return typeof current === 'number' ? current : undefined;
}

function clip(text: string, max = MAX_TITLE_CHARS): string {
  const line = text.trim().replace(/\s+/g, ' ');
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

function commandText(command: unknown): string {
  if (typeof command === 'string') return command;
  if (Array.isArray(command)) return command.map(String).join(' ');
  return '';
}

/**
 * Keeps resume-time history replay (and other turns) out of the new turn
 * (Multica `codexTurnNotificationGate`). Armed before `turn/start` because
 * notifications can precede its response; `turn/started` names the turn.
 *
 * 日本語
 * 再開時の履歴リプレイ（や他のターン）を新しいターンに混ぜないためのゲート
 * （Multica の `codexTurnNotificationGate`）。通知が `turn/start` のレスポンスより先に
 * 届き得るので、`turn/start` を送る前に arm（有効化）しておく。`turn/started` がターンの ID を示す。
 *
 * 【補足】accept() の判定:
 * - arm 前の通知はすべて捨てる（再開時に流れてくる過去の履歴など）。
 * - turn/started を受けたらそのターン ID を記録して以降の基準にする。
 * - turn/completed、item/*、thread/status/changed は、ターン ID が分かっていて一致しない場合だけ捨てる。
 * - それ以外（error など）は通す。
 */
export class CodexTurnGate {
  private armed = false;
  private started = false;
  turnId: string | undefined;

  arm(): void {
    this.armed = true;
  }

  accept(method: string, params: Json | undefined): boolean {
    if (!this.armed) return false;
    if (method === 'turn/started') {
      this.started = true;
      this.turnId = nestedString(params, 'turn', 'id');
      return true;
    }
    if (method === 'turn/completed') {
      if (!this.started) return true;
      const id = nestedString(params, 'turn', 'id');
      return !this.turnId || !id || id === this.turnId;
    }
    if (method.startsWith('item/') || method === 'thread/status/changed') {
      if (!this.started) return true;
      const id =
        typeof params?.['turnId'] === 'string' ? params['turnId'] : undefined;
      return !this.turnId || !id || id === this.turnId;
    }
    // A terminal `error` may be the first thing a failed turn produces.
    // 失敗したターンが最初に出すものが終端の `error` であることもある。
    return true;
  }
}

// 【補足】codex のサーバー発承認リクエストの種類と、JSON-RPC メソッド名との対応表。
// legacy: true は旧形式のメソッド（execCommandApproval / applyPatchApproval）で、応答の decision 値の形式が異なる。
type ApprovalKind = 'command' | 'fileChange' | 'permissions' | 'elicitation';

const APPROVAL_METHODS: Record<
  string,
  { kind: ApprovalKind; legacy: boolean }
> = {
  'item/commandExecution/requestApproval': { kind: 'command', legacy: false },
  execCommandApproval: { kind: 'command', legacy: true },
  'item/fileChange/requestApproval': { kind: 'fileChange', legacy: false },
  applyPatchApproval: { kind: 'fileChange', legacy: true },
  'item/permissions/requestApproval': { kind: 'permissions', legacy: false },
  'mcpServer/elicitation/request': { kind: 'elicitation', legacy: false },
};

const FULL_OPTIONS: SessionAgentPermissionPrompt['options'] = [
  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
  {
    optionId: 'allow_always',
    // codex keeps the grant on this agent's thread, which only this chat
    // resumes (the native session is bound per chat session and agent).
    // codex はこの許可をこのエージェントのスレッドに保持し、そのスレッドを再開するのはこのチャットだけ
    // （ネイティブセッションはチャットセッションとエージェントの組ごとに紐付く）。
    name: 'Allow for the rest of this chat',
    kind: 'allow_always',
  },
  { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
];
// 【補足】コマンド実行とファイル変更には「このチャットの間は常に許可」を提示するが、
// 権限付与（permissions）と MCP の elicitation（追加入力要求）には今回限りの選択肢だけを提示する。
const ONCE_OPTIONS: SessionAgentPermissionPrompt['options'] = [
  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
  { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
];

// 【補足】codex の承認リクエスト（method + params）から、人間に見せる権限プロンプトを作る。
// 承認系メソッドでなければ undefined。種類ごとにツール名とタイトルを決め、reason があれば添える。
export function codexApprovalPrompt(
  requestId: string,
  method: string,
  params: Json | undefined,
): SessionAgentPermissionPrompt | undefined {
  const spec = APPROVAL_METHODS[method];
  if (!spec) return undefined;
  let title: string;
  let toolName: string;
  switch (spec.kind) {
    case 'command': {
      toolName = 'exec_command';
      const command = commandText(params?.['command']);
      title = command ? `exec_command: ${clip(command)}` : 'exec_command';
      break;
    }
    case 'fileChange':
      toolName = 'patch_apply';
      title = 'patch_apply: edit files';
      break;
    case 'permissions':
      toolName = 'permissions';
      title = 'permissions: grant additional access';
      break;
    case 'elicitation': {
      toolName = 'mcp_elicitation';
      const server =
        typeof params?.['serverName'] === 'string' ? params['serverName'] : '';
      title = server ? `mcp_elicitation: ${clip(server)}` : 'mcp_elicitation';
      break;
    }
    default: {
      const exhaustive: never = spec.kind;
      return exhaustive;
    }
  }
  const reason = typeof params?.['reason'] === 'string' ? params['reason'] : '';
  if (reason) title = clip(`${title} (${reason})`);
  const inputPreview = previewJson(params, MAX_INPUT_PREVIEW_CHARS);
  return {
    requestId,
    title,
    toolName,
    ...(inputPreview ? { inputPreview } : {}),
    options:
      spec.kind === 'command' || spec.kind === 'fileChange'
        ? FULL_OPTIONS
        : ONCE_OPTIONS,
  };
}

/**
 * The reply to an approval request for the chosen option.
 * TODO(multi-agent): verify against real codex CLI — every decision value:
 * v2 `accept` / `acceptForSession` / `decline`; legacy
 * `execCommandApproval` / `applyPatchApproval` `approved` /
 * `approved_for_session` / `denied` (Multica answers `accept` to both, which
 * is itself unverified); the permissions grant shape; and the elicitation
 * `accept` / `decline` actions.
 *
 * 日本語
 * 選ばれた選択肢に対する、承認リクエストへの応答を作る。
 * TODO(multi-agent): 実際の codex CLI で確認する — すべての decision 値:
 * v2 の `accept` / `acceptForSession` / `decline`、旧形式の
 * `execCommandApproval` / `applyPatchApproval` の `approved` /
 * `approved_for_session` / `denied`（Multica は両方に `accept` と答えるが、それ自体未検証）、
 * permissions の許可の形、elicitation の `accept` / `decline` アクション。
 */
export function codexApprovalResponse(
  method: string,
  params: Json | undefined,
  optionId: string | undefined,
): unknown {
  // 【補足】optionId が undefined（ラン終了・取り下げ等で回答が得られなかった）なら allow=false、
  // つまり拒否として応答する。安全側に倒す設計。
  const spec = APPROVAL_METHODS[method];
  const allow = optionId === 'allow_once' || optionId === 'allow_always';
  const always = optionId === 'allow_always';
  if (!spec) return {};
  switch (spec.kind) {
    case 'command':
    case 'fileChange':
      if (spec.legacy) {
        return {
          decision: allow
            ? always
              ? 'approved_for_session'
              : 'approved'
            : 'denied',
        };
      }
      return {
        decision: allow ? (always ? 'acceptForSession' : 'accept') : 'decline',
      };
    // 【補足】permissions: 許可する場合は要求された network / fileSystem をそのまま返し、
    // 拒否時は空の許可を返す。scope は 'turn'（このターンだけ有効）。
    case 'permissions': {
      const granted: Json = {};
      const requested = asRecord(params?.['permissions']);
      if (allow && requested) {
        for (const key of ['network', 'fileSystem']) {
          if (requested[key] !== undefined && requested[key] !== null) {
            granted[key] = requested[key];
          }
        }
      }
      return { permissions: granted, scope: 'turn' };
    }
    case 'elicitation':
      return allow
        ? { action: 'accept', content: null }
        : { action: 'decline', content: null };
    default:
      return {};
  }
}

// 【補足】こちらから codex に送った JSON-RPC リクエストのうち、応答待ちのもの。
// id → PendingRequest の Map で管理し、応答行が来たら resolve/reject する（Java の CompletableFuture 的な扱い）。
interface PendingRequest {
  method: string;
  resolve(result: unknown): void;
  reject(error: Error): void;
  timer?: ReturnType<typeof setTimeout>;
}

interface AttemptOutcome {
  result: AgentAdapterTurnResult;
  /** `thread/resume` could not be read: start again in a new process. （`thread/resume` の応答を読めなかった: 新しいプロセスでやり直す。） */
  retryFresh: boolean;
}

// 【補足】codex アダプターを生成する。タイムアウトは既定値にオプションを上書きマージする
// （スプレッド構文 `{...a, ...b}` は後ろが優先）。
export function createCodexAppServerAdapter(
  options: CodexAppServerAdapterOptions = {},
): AgentAdapter {
  const executable = options.executable || 'codex';
  const baseEnv = options.env ?? process.env;
  const spawnProcess = options.spawn ?? spawnAgentProcess;
  const timeouts: CodexTimeouts = {
    ...DEFAULT_CODEX_TIMEOUTS,
    ...options.timeouts,
  };
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;

  // 【補足】codex app-server プロセスを 1 回起動してターンを実行する内部関数。
  // resumeThreadId が undefined なら新規スレッド。例外は投げず AttemptOutcome を返す。
  const attempt = async (
    input: AgentAdapterTurnInput,
    resumeThreadId: string | undefined,
  ): Promise<AttemptOutcome> => {
    let child: AgentProcess;
    try {
      child = spawnProcess(
        executable,
        buildCodexArgs(input.sessionSendServer),
        {
          cwd: input.cwd,
          env: scrubAgentEnv(baseEnv),
        },
      );
    } catch (error) {
      return {
        result: {
          status: 'failed',
          outputText: '',
          error: `Could not start codex (${executable}): ${(error as Error).message}`,
        },
        retryFresh: false,
      };
    }

    const stderr = new TailBuffer();
    child.stderr?.on('data', (chunk: Buffer) => stderr.append(chunk));
    child.stdin?.on('error', () => {
      // EPIPE after exit; the exit path reports it.
      // 終了後の EPIPE は無視する。終了処理側が報告する。
    });

    let nextId = 0;
    const pending = new Map<number, PendingRequest>();
    // Assigned from callbacks: typed initializers keep TypeScript from
    // narrowing these to their initial value in the code after the awaits.
    // コールバック内で代入される変数: 型付きの初期化子にしておくと、TypeScript が
    // await 以降のコードでこれらを初期値の型に絞り込む（narrowing）のを防げる。
    let transportError = undefined as CodexTransportError | undefined;
    // 【補足】通信路（プロセス）が使えなくなったときの処理。最初のエラーだけを記録し
    // （`??=` は左辺が null/undefined のときだけ代入）、応答待ちのリクエストを全部 reject し、
    // ターン待ちも解除する。
    const failTransport = (error: CodexTransportError) => {
      transportError ??= error;
      for (const [id, request] of pending) {
        if (request.timer) clearTimeout(request.timer);
        pending.delete(id);
        request.reject(transportError);
      }
      settleTurn();
    };

    // 【補足】JSON-RPC の送信ヘルパー群。
    // - write: `jsonrpc: '2.0'` を付けて 1 行で stdin に書く。
    // - request: 連番 id を振って送り、応答（またはタイムアウト）で決着する Promise を返す。
    // - notify: id 無しの通知を送る（応答は来ない）。
    const write = (message: Json) => {
      const stdin = child.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) return;
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    };
    const request = (method: string, params: unknown, timeoutMs: number) =>
      new Promise<unknown>((resolve, reject) => {
        if (transportError) {
          reject(transportError);
          return;
        }
        const id = ++nextId;
        const entry: PendingRequest = { method, resolve, reject };
        if (timeoutMs > 0) {
          entry.timer = setTimeout(() => {
            pending.delete(id);
            // A timed-out handshake has an unknown outcome: the process is
            // treated as unusable.
            // タイムアウトしたハンドシェイクは結果が不明なので、そのプロセスは使用不能として扱う。
            const error = new CodexTransportError(
              `codex ${method} timed out after ${timeoutMs}ms.`,
            );
            reject(error);
            failTransport(error);
          }, timeoutMs);
          entry.timer.unref?.();
        }
        pending.set(id, entry);
        write({ id, method, params });
      });
    const notify = (method: string, params?: unknown) =>
      write(params === undefined ? { method } : { method, params });

    // ---- turn state ----
    // ---- ターンの状態 ----
    // 【補足】ターン中に通知ハンドラーから更新される状態。finalAnswer は phase が final_answer の
    // agentMessage、lastAgentMessage は最後の agentMessage（最終回答が無いときの代替）。
    let threadId: string | undefined;
    const gate = new CodexTurnGate();
    let turnDone = false as boolean;
    let turnStatus = undefined as string | undefined;
    let turnError = undefined as string | undefined;
    let finalAnswer = '';
    let lastAgentMessage = '';
    let totalTokens = undefined as number | undefined;
    let sawProgress = false as boolean;
    let timeoutError = undefined as string | undefined;
    const steps = new Map<string, SessionAgentStep>();
    /** Held approval requests: JSON-RPC id → method/params. （保留中の承認リクエスト: JSON-RPC id → method/params。） */
    const heldApprovals = new Map<
      string,
      { id: unknown; method: string; params?: Json }
    >();
    let approvalChain: Promise<void> = Promise.resolve();
    let stopping = false;
    /** Thread token total before this turn, from the first usage update. （このターン開始前のスレッド累計トークン数。最初の使用量更新から求める。） */
    let tokenBaseline = undefined as number | undefined;
    // 【補足】turnSettled は「ターンの決着」を待つための Promise。resolve 関数を外に取り出して
    // （deferred パターン）、turn/completed・タイムアウト・通信エラーなど複数の箇所から決着させる。
    let settle: (() => void) | undefined;
    const turnSettled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    function settleTurn() {
      settle?.();
    }
    let cancelled = false as boolean;
    /** `turn/start` was written: a cancel interrupts the turn from then on. （`turn/start` を書き込み済み: 以後のキャンセルはターンを中断（interrupt）する。） */
    let turnRequested = false as boolean;
    /** The turn's id from the `turn/start` response, if `turn/started` lags. （`turn/started` が遅れた場合に使う、`turn/start` レスポンス由来のターン ID。） */
    let requestedTurnId = undefined as string | undefined;
    let interruptSent = false as boolean;
    /**
     * Interrupts the cancelled turn once its id is known (`turn/started`, or
     * the `turn/start` response), so codex records it as interrupted; then
     * stops waiting after `interruptMs`. Sent at most once.
     * TODO(multi-agent): verify against real codex CLI — `turn/interrupt`
     * params.
     *
     * 日本語
     * キャンセルされたターンの ID が分かった時点（`turn/started` か `turn/start` のレスポンス）で
     * そのターンを中断し、codex に「中断された」と記録させる。その後 `interruptMs` で待つのをやめる。
     * 送信は高々 1 回。
     * TODO(multi-agent): 実際の codex CLI で確認する — `turn/interrupt` のパラメーター。
     *
     * 【補足】settleTurn / interruptTurn は `function` 宣言なので巻き上げ（hoisting）され、
     * これより上で定義した failTransport からも settleTurn を呼べる。
     */
    function interruptTurn() {
      const turnId = gate.turnId ?? requestedTurnId;
      if (!cancelled || interruptSent || !threadId || !turnId) return;
      interruptSent = true;
      void request(
        'turn/interrupt',
        { threadId, turnId },
        timeouts.interruptMs,
      ).catch(() => {});
    }

    // ---- timers (paused while an approval is held) ----
    // ---- タイマー（承認を保留している間は停止する） ----
    // 【補足】人間の回答待ちは何分かかってもよいので、その間は無活動タイムアウトを止める。
    // armTimers() は通知を受けるたびに呼ばれ、無活動タイマーをリセットする（ウォッチドッグ）。
    // まだ最初の item が来ていなければ「初動なし」タイマーも張る。
    let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
    let firstProgressTimer: ReturnType<typeof setTimeout> | undefined;
    let timersArmed = false;
    const clearTimers = () => {
      if (inactivityTimer) clearTimeout(inactivityTimer);
      if (firstProgressTimer) clearTimeout(firstProgressTimer);
      inactivityTimer = undefined;
      firstProgressTimer = undefined;
    };
    const armTimers = () => {
      clearTimers();
      if (stopping || !timersArmed || turnDone || heldApprovals.size > 0)
        return;
      inactivityTimer = setTimeout(() => {
        timeoutError = `codex produced no activity for ${timeouts.inactivityMs}ms.`;
        settleTurn();
      }, timeouts.inactivityMs);
      inactivityTimer.unref?.();
      if (!sawProgress) {
        firstProgressTimer = setTimeout(() => {
          timeoutError = `codex made no progress within ${timeouts.firstTurnNoProgressMs}ms of starting the turn.`;
          settleTurn();
        }, timeouts.firstTurnNoProgressMs);
        firstProgressTimer.unref?.();
      }
    };

    const emitStep = (step: SessionAgentStep) => {
      steps.set(step.id, step);
      input.onEvent({ type: 'step', step });
    };

    // 【補足】通知の threadId が自分のスレッドと異なれば true（他スレッドの通知は無視する）。
    const isOtherThread = (params: Json | undefined) => {
      const id = params?.['threadId'];
      return (
        typeof id === 'string' && threadId !== undefined && id !== threadId
      );
    };

    // 【補足】item/started・item/completed 等の通知を処理する。item.type ごとの対応:
    // - agentMessage（完了時のみ）: テキストを text_delta として丸ごと通知。phase が final_answer なら最終回答。
    // - reasoning（完了時のみ）: summary / content を連結して thought_delta として通知。
    // - commandExecution / fileChange / mcpToolCall: ステップ（running → completed/failed）として通知。
    const handleItem = (method: string, params: Json | undefined) => {
      const item = asRecord(params?.['item']);
      if (!item) return;
      const type = item['type'];
      const id = typeof item['id'] === 'string' ? item['id'] : undefined;
      const status =
        typeof item['status'] === 'string' ? item['status'] : undefined;
      const finished: SessionAgentStep['status'] =
        status === 'failed' || status === 'declined' ? 'failed' : 'completed';
      if (type === 'agentMessage') {
        if (method !== 'item/completed') return;
        const text = typeof item['text'] === 'string' ? item['text'] : '';
        if (!text) return;
        lastAgentMessage = text;
        if (item['phase'] === 'final_answer') finalAnswer = text;
        input.onEvent({ type: 'text_delta', text });
        return;
      }
      if (type === 'reasoning' && method === 'item/completed') {
        // TODO(multi-agent): verify against real codex CLI — reasoning item
        // shape (`summary` / `content` arrays).
        // TODO(multi-agent): 実際の codex CLI で確認する — reasoning アイテムの形（`summary` / `content` 配列）。
        const parts = [item['summary'], item['content']]
          .flatMap((value) => (Array.isArray(value) ? value : []))
          .map((part) =>
            typeof part === 'string'
              ? part
              : (nestedString(part, 'text') ?? ''),
          )
          .filter(Boolean);
        if (parts.length > 0)
          input.onEvent({ type: 'thought_delta', text: parts.join('\n') });
        return;
      }
      if (!id) return;
      let title: string | undefined;
      if (type === 'commandExecution') {
        const command = commandText(item['command']);
        title = command ? `exec_command: ${clip(command)}` : 'exec_command';
      } else if (type === 'fileChange') {
        const changes = Array.isArray(item['changes'])
          ? item['changes'].length
          : 0;
        title = `patch_apply: ${changes} file${changes === 1 ? '' : 's'}`;
      } else if (type === 'mcpToolCall') {
        const tool =
          typeof item['tool'] === 'string' && item['tool'].trim()
            ? item['tool']
            : 'mcp_tool';
        title = clip(tool);
      }
      if (!title) return;
      emitStep({
        id,
        title: steps.get(id)?.title ?? title,
        status: method === 'item/started' ? 'running' : finished,
      });
    };

    // 【補足】codex からの通知（id 無しメッセージ）を処理する。他スレッドやゲートで弾かれたものは捨てる。
    // - item/*: 進捗ありとしてタイマーをリセットし handleItem へ。
    // - turn/started: 保留中のキャンセルがあれば中断を送る。
    // - turn/completed: ステータス・エラー・使用量を記録してターンを決着させる。
    // - thread/tokenUsage/updated: スレッド累計からこのターン分のトークン数を算出して通知。
    // - error: 再試行予定（willRetry）でなければ最初のエラーメッセージを記録。
    const handleNotification = (method: string, params: Json | undefined) => {
      if (isOtherThread(params)) return;
      if (!gate.accept(method, params)) return;
      if (method.startsWith('item/')) {
        sawProgress = true;
        armTimers();
        handleItem(method, params);
        return;
      }
      armTimers();
      switch (method) {
        case 'turn/started':
          // A cancel that landed while `turn/start` was in flight.
          // `turn/start` の応答待ちの間に届いたキャンセルをここで処理する。
          interruptTurn();
          return;
        case 'turn/completed': {
          if (turnDone) return;
          turnDone = true;
          const turn = asRecord(params?.['turn']);
          turnStatus = nestedString(turn, 'status');
          if (turnStatus === 'failed') {
            turnError ??=
              nestedString(turn, 'error', 'message') || 'codex turn failed';
          }
          // TODO(multi-agent): verify against real codex CLI — where the
          // turn's token usage is reported (Multica scans rollout files).
          // TODO(multi-agent): 実際の codex CLI で確認する — ターンのトークン使用量がどこで
          // 報告されるか（Multica は rollout ファイルを走査している）。
          const usage = asRecord(turn?.['usage']);
          if (usage) {
            const total =
              (typeof usage['total_tokens'] === 'number'
                ? usage['total_tokens']
                : 0) ||
              Number(usage['input_tokens'] ?? 0) +
                Number(usage['output_tokens'] ?? 0);
            if (total > 0) {
              totalTokens = total;
              input.onEvent({ type: 'usage', totalTokens: total });
            }
          }
          clearTimers();
          settleTurn();
          return;
        }
        case 'thread/tokenUsage/updated': {
          // TODO(multi-agent): verify against real codex CLI — this
          // notification and its `tokenUsage.total` / `.last` shape. The
          // run's tokens are the thread total minus the total before the
          // first update of this turn.
          // TODO(multi-agent): 実際の codex CLI で確認する — この通知と、その
          // `tokenUsage.total` / `.last` の形。ランのトークン数は、スレッドの累計から
          // このターン最初の更新より前の累計を引いたもの。
          // 【補足】例: 最初の更新で total=1200, last=200 なら基準値は 1000。以後 total=1500 なら
          // このターンは 500 トークン。
          const usage = asRecord(params?.['tokenUsage']);
          const total = nestedNumber(usage, 'total', 'totalTokens');
          if (total === undefined) return;
          const last = nestedNumber(usage, 'last', 'totalTokens') ?? 0;
          tokenBaseline ??= Math.max(0, total - last);
          const turnTokens = total - tokenBaseline;
          if (turnTokens > 0) {
            totalTokens = turnTokens;
            input.onEvent({ type: 'usage', totalTokens: turnTokens });
          }
          return;
        }
        case 'error': {
          if (params?.['willRetry'] === true) return;
          const message =
            nestedString(params, 'error', 'message') ??
            nestedString(params, 'message');
          if (message) turnError ??= message;
          return;
        }
        default:
          return;
      }
    };

    // 【補足】codex 発のリクエスト（id と method を両方持つメッセージ）を処理する。
    // 承認系でなければ「メソッド無し」エラーで応答し、ターンのエラーとして記録する。
    // 承認系なら id を保留し、タイマーを止め、approvalChain で 1 件ずつ人間に聞く。
    const handleServerRequest = (
      id: unknown,
      method: string,
      params: Json | undefined,
    ) => {
      const prompt = codexApprovalPrompt(String(id), method, params);
      if (!prompt) {
        const message = `unsupported codex app-server request: ${method}`;
        turnError ??= message;
        write({ id, error: { code: JSON_RPC_METHOD_NOT_FOUND, message } });
        return;
      }
      const key = prompt.requestId;
      heldApprovals.set(key, { id, method, params });
      clearTimers();
      // One approval is put to the person at a time (the orchestrator keeps
      // one pending prompt per run); later ones wait here, unannounced, with
      // their JSON-RPC ids still held.
      // TODO(multi-agent): verify against real codex CLI — whether approval
      // requests can be outstanding concurrently.
      // 人間に問い合わせる承認は一度に 1 つ（オーケストレーターはランごとに保留中のプロンプトを
      // 1 つしか持たない）。後続はその JSON-RPC id を保留したまま、告知されずにここで待つ。
      // TODO(multi-agent): 実際の codex CLI で確認する — 承認リクエストが同時に複数未解決になり得るか。
      approvalChain = approvalChain
        .then(async () => {
          if (!heldApprovals.has(key)) return;
          input.onEvent({ type: 'permission_request', prompt });
          const optionId = await input
            .awaitPermission(prompt)
            .catch(() => undefined);
          answer(key, optionId);
        })
        .catch(() => {
          // Keep the chain alive for later requests.
          // 後続のリクエストのためにチェーンを生かしておく。
        });
    };

    // 【補足】保留中の承認に応答を返し、permission_resolved を通知してタイマーを再開する。
    // 既に応答済み（heldApprovals に無い）なら何もしない（二重応答の防止）。
    const answer = (key: string, optionId: string | undefined) => {
      const held = heldApprovals.get(key);
      if (!held) return;
      heldApprovals.delete(key);
      write({
        id: held.id,
        result: codexApprovalResponse(held.method, held.params, optionId),
      });
      input.onEvent({ type: 'permission_resolved', requestId: key });
      armTimers();
    };

    // 【補足】stdout の 1 行を JSON-RPC メッセージとして振り分ける。
    // - id あり + method あり → codex からのリクエスト（handleServerRequest）。
    // - id あり + method なし → こちらのリクエストへの応答（pending から取り出して resolve/reject）。
    // - id なし + method あり → 通知（handleNotification）。
    const handleLine = (raw: string) => {
      let message: Json;
      try {
        message = JSON.parse(raw) as Json;
      } catch {
        return;
      }
      const method =
        typeof message['method'] === 'string' ? message['method'] : undefined;
      const params = asRecord(message['params']);
      if (
        'id' in message &&
        message['id'] !== null &&
        message['id'] !== undefined
      ) {
        if (method) {
          handleServerRequest(message['id'], method, params);
          return;
        }
        const id = Number(message['id']);
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        const error = asRecord(message['error']);
        if (error) {
          entry.reject(
            new CodexRpcError(
              entry.method,
              typeof error['code'] === 'number' ? error['code'] : undefined,
              typeof error['message'] === 'string' ? error['message'] : 'error',
            ),
          );
        } else {
          entry.resolve(message['result']);
        }
        return;
      }
      if (method) handleNotification(method, params);
    };

    // 【補足】stdout の終端・行長超過・プロセスのエラー・プロセス終了は、いずれも通信路の失敗として
    // failTransport に集約する（応答待ちを全部 reject し、ターン待ちを解除する）。
    const reading = child.stdout
      ? readJsonLines(child.stdout, handleLine, maxLineBytes).then(
          () =>
            failTransport(new CodexTransportError('codex closed its output.')),
          (error) =>
            failTransport(
              error instanceof LineTooLongError
                ? new CodexTransportError(error.message, true)
                : new CodexTransportError(String(error)),
            ),
        )
      : Promise.resolve();
    child.on('error', (error) =>
      failTransport(
        new CodexTransportError(
          `Could not start codex (${executable}): ${error.message}`,
        ),
      ),
    );
    void waitForExit(child).then(() =>
      failTransport(new CodexTransportError('codex exited.')),
    );

    const onAbort = () => {
      cancelled = true;
      if (!turnRequested) {
        // No turn yet (initialize, thread/resume, thread/start): unwind now.
        // Pending requests reject, and `request` refuses every later one, so
        // the prompt is never sent with `turn/start`; `failed` reports
        // `cancelled` and stops the process.
        // まだターンが無い（initialize, thread/resume, thread/start の段階）: すぐに巻き戻す。
        // 応答待ちのリクエストは reject され、`request` は以後のすべてを拒否するので、プロンプトが
        // `turn/start` で送られることはない。`failed` は `cancelled` を報告しプロセスを止める。
        failTransport(new CodexTransportError('codex turn cancelled.'));
        return;
      }
      // Interrupt the turn so codex records it as interrupted (now, or once
      // its id arrives), then stop.
      // codex に「中断された」と記録させるため、ターンを中断する（今すぐ、または ID が届き次第）。その後停止する。
      interruptTurn();
      // No turn id by then (`turn/start` still unanswered): unwind instead of
      // waiting out its handshake timeout.
      // その時点でもターン ID が無い（`turn/start` が未応答）なら、ハンドシェイクのタイムアウトを
      // 待ち切らずに巻き戻す。
      const timer = setTimeout(() => {
        if (interruptSent) settleTurn();
        else failTransport(new CodexTransportError('codex turn cancelled.'));
      }, timeouts.interruptMs);
      timer.unref?.();
    };
    if (input.signal.aborted) onAbort();
    else input.signal.addEventListener('abort', onAbort, { once: true });

    // 【補足】後始末: 中断リスナー解除、タイマー停止、保留中の承認をすべて拒否で応答、
    // プロセスグループを停止、stdout の読み込み完了を待つ。
    const stop = async () => {
      stopping = true;
      input.signal.removeEventListener('abort', onAbort);
      clearTimers();
      // Never leave codex waiting on a held approval.
      // 保留中の承認で codex を待たせたままにしない。
      for (const key of [...heldApprovals.keys()]) answer(key, undefined);
      await terminateAgentProcess(child, timeouts.terminateGraceMs);
      await reading;
    };
    const stderrSuffix = () => {
      const tail = stderr.toString().trim();
      return tail ? `\n${tail.slice(-2_000)}` : '';
    };
    // 【補足】失敗時の結果を作る。キャンセル済みなら status は 'cancelled' でエラー文は付けない。
    // retryFresh=true なら runTurn が新しいプロセス・新規スレッドで 1 回やり直す。
    const failed = async (
      error: string,
      retryFresh = false,
    ): Promise<AttemptOutcome> => {
      await stop();
      return {
        result: {
          status: cancelled ? 'cancelled' : 'failed',
          outputText: finalAnswer || lastAgentMessage,
          ...(cancelled ? {} : { error: `${error}${stderrSuffix()}` }),
          ...(threadId ? { nativeSessionId: threadId } : {}),
        },
        retryFresh,
      };
    };

    // 【補足】手順 1: ハンドシェイク（initialize リクエスト → initialized 通知）。
    try {
      await request(
        'initialize',
        {
          clientInfo: { name: 'qwen-code', title: 'Qwen Code', version: '1' },
          capabilities: { experimentalApi: true },
        },
        timeouts.handshakeMs,
      );
    } catch (error) {
      return failed(`codex initialize failed: ${(error as Error).message}`);
    }
    notify('initialized');

    let resumeRejected = false;
    // A thread started here (no resume requested, or the resume refused)
    // holds none of the history the delta assumes.
    // ここで開始したスレッド（再開を要求しなかった、または再開が拒否された）は、差分（delta）が
    // 前提とする履歴を何も持っていない。
    // 【補足】手順 2: スレッドの再開または新規作成。
    let startedFresh = false;
    if (resumeThreadId) {
      try {
        const result = await request(
          'thread/resume',
          {
            threadId: resumeThreadId,
            cwd: input.cwd,
            model: input.model ?? null,
            // Re-asserted on every resume rather than trusted to persist with
            // the thread: the approval contract must not rest on codex
            // keeping these across resumes (see thread/start below). A codex
            // that refuses the fields falls back to a fresh thread, which
            // carries them.
            // スレッドに保存されることを信用せず、再開のたびに改めて指定する: 承認の約束事が、
            // codex が再開をまたいでこれらを保持することに依存してはならない（下の thread/start 参照）。
            // これらのフィールドを拒否する codex は新規スレッドにフォールバックし、そちらで指定される。
            approvalPolicy: 'on-request',
            sandbox: 'read-only',
          },
          timeouts.threadSetupMs,
        );
        threadId = nestedString(result, 'thread', 'id');
      } catch (error) {
        if (error instanceof CodexTransportError) {
          // A resume response too large for the line cap means the thread
          // cannot be handed to us at all (and the process is now wedged
          // writing it): retire it and start over in a new process.
          // 再開レスポンスが行長上限を超える場合、そのスレッドはそもそも受け取れない（しかもプロセスは
          // それを書き込もうとして詰まっている）: スレッドを破棄し、新しいプロセスでやり直す。
          return failed(
            `codex thread/resume failed: ${error.message}`,
            error.overflow,
          );
        }
        // Unknown thread, schema drift, ...: fall back to a fresh thread.
        // 未知のスレッド、スキーマの食い違いなど: 新規スレッドにフォールバックする。
      }
      if (!threadId) resumeRejected = true;
    }
    if (!threadId) {
      try {
        const result = await request(
          'thread/start',
          {
            model: input.model ?? null,
            cwd: input.cwd,
            approvalPolicy: 'on-request',
            // Pinned to read-only (session-multi-agent design §8-1; the contract in the file
            // header): every write, and every command that must leave the
            // read-only sandbox, is escalated and asks the person in the
            // session; read-only commands inside the sandbox run without
            // asking. Under `workspace-write`, `on-request` would let writes
            // inside the workspace through without asking.
            // Observed with codex 0.155.1 (acceptance 2.5): `ls` ran without
            // a prompt; apply_patch asked, and allow / reject were honoured.
            // thread/resume re-sends both pins.
            // read-only に固定する（session-multi-agent 設計 §8-1、ファイル冒頭の約束事）: すべての
            // 書き込みと、read-only サンドボックスの外に出る必要があるすべてのコマンドは昇格扱いとなり、
            // セッション内で人間に確認する。サンドボックス内の読み取り専用コマンドは確認無しで動く。
            // `workspace-write` だと、`on-request` はワークスペース内の書き込みを確認無しに通してしまう。
            // codex 0.155.1 での観測（受け入れ基準 2.5）: `ls` は確認無しで動き、apply_patch は確認を求め、
            // allow / reject が尊重された。thread/resume でも両方の固定値を送り直す。
            sandbox: 'read-only',
            // TODO(multi-agent): verify against real codex CLI — that
            // `developerInstructions` carries the persona and persists with
            // the thread across resumes.
            // TODO(multi-agent): 実際の codex CLI で確認する — `developerInstructions` がペルソナを運び、
            // 再開をまたいでスレッドに保持されること。
            developerInstructions: input.instructions ?? null,
            persistExtendedHistory: true,
          },
          timeouts.threadSetupMs,
        );
        threadId = nestedString(result, 'thread', 'id');
      } catch (error) {
        return failed(`codex thread/start failed: ${(error as Error).message}`);
      }
      if (!threadId) return failed('codex thread/start returned no thread id.');
      startedFresh = true;
    }
    input.onEvent({ type: 'native_session', nativeSessionId: threadId });

    // 【補足】手順 3: ゲートを有効化してから turn/start を送る（応答より先に届く通知を取りこぼさないため）。
    // 新規スレッドなら freshPrompt（会話の最初から）、再開なら prompt（差分）を送る。
    gate.arm();
    turnRequested = true;
    try {
      const started = await request(
        'turn/start',
        {
          threadId,
          input: [
            {
              type: 'text',
              text: startedFresh
                ? (input.freshPrompt ?? input.prompt)
                : input.prompt,
            },
          ],
        },
        timeouts.handshakeMs,
      );
      requestedTurnId = nestedString(started, 'turn', 'id');
      interruptTurn();
    } catch (error) {
      if (!turnDone)
        return failed(`codex turn/start failed: ${(error as Error).message}`);
    }
    // 【補足】手順 4: タイマーを有効化し、ターンの決着（turnSettled）を待ってからプロセスを止める。
    timersArmed = true;
    armTimers();

    await turnSettled;
    await stop();

    // 【補足】手順 5: 結果の組み立て。キャンセル → 未完了（タイムアウト/通信エラー）→
    // 中断・エラー → 成功 の順に判定する。
    const outputText = finalAnswer || lastAgentMessage;
    const base = {
      outputText,
      nativeSessionId: threadId,
      ...(resumeRejected ? { resumeRejected: true } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
    };
    if (cancelled)
      return { result: { status: 'cancelled', ...base }, retryFresh: false };
    if (!turnDone) {
      const reason =
        timeoutError ??
        transportError?.message ??
        'codex ended without completing the turn.';
      return {
        result: {
          status: 'failed',
          ...base,
          error: `${reason}${stderrSuffix()}`,
        },
        retryFresh: false,
      };
    }
    const interrupted =
      turnStatus === 'cancelled' ||
      turnStatus === 'canceled' ||
      turnStatus === 'aborted' ||
      turnStatus === 'interrupted';
    if (interrupted || turnError) {
      return {
        result: {
          status: 'failed',
          ...base,
          error: turnError ?? 'codex turn was interrupted.',
        },
        retryFresh: false,
      };
    }
    return { result: { status: 'completed', ...base }, retryFresh: false };
  };

  return {
    program: 'codex',
    // 【補足】AgentAdapter.runTurn の実装。1 回目が retryFresh（再開レスポンスが大きすぎる等）を
    // 返し、かつ中断されていなければ、新規スレッドで 1 回だけやり直し resumeRejected を付ける。
    async runTurn(
      input: AgentAdapterTurnInput,
    ): Promise<AgentAdapterTurnResult> {
      const first = await attempt(input, input.nativeSessionId);
      if (!first.retryFresh || input.signal.aborted) return first.result;
      const second = await attempt(input, undefined);
      return { ...second.result, resumeRejected: true };
    },
  };
}
