/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * ワークスペースに永続するエージェントの ID、それらを実行できる Agent Host、外部呼び出し元にアクセスを許す A2A の権限付与を表す型です。
 * Agent Team のチームメイトはリーダーとともに終了しますが、ワークスペースエージェントは独立して存続し、session-agents オーケストレーター（`agents/session-agents`）を通じてチャットセッション内の @ メンションに応答します。
 * @fileoverview Types for durable workspace agent identities, the Agent
 * Hosts that can run them, and the A2A grants that open them to outside
 * callers.
 *
 * The distinction from Agent Team: a teammate dies with its leader. A workspace
 * agent persists independently and answers @-mentions in chat sessions through
 * the session-agents orchestrator (`agents/session-agents`).
 */

import type { HostProgramProbe } from '../session-agents/contract.js';

export const AGENTS_SCHEMA_VERSION = 1;
export const AGENT_HOST_REPLACEMENT_REQUIRED =
  'Agent Host replacement requires enrollment.';
/**
 * A Replace sent with a secret an enrolled Host already holds: the Host
 * makes a new one and sends the Replace again.
 *
 * 日本語
 * 既存の Host が保持する秘密値で Replace を要求した場合、Host は新しい秘密値を作成し、Replace を再送します。
 */
export const AGENT_HOST_ALREADY_ENROLLED =
  'This Agent Host secret is already enrolled.';
/** What the enroll route answers for an enrollment the store refused. （ストアが明示的に登録を拒否したとき、登録ルートが返す応答です。） */
export const AGENT_HOST_ENROLLMENT_REFUSED = 'Agent Host enrollment refused.';
/** ...and for one it could not complete (busy or failing); retry it. （ストアが使用中または障害で完了できなかった登録には、再試行可能な応答を返します。） */
export const AGENT_HOST_ENROLLMENT_UNAVAILABLE =
  'Agent Host enrollment did not complete; retry.';
/**
 * A secret a Host proposes for itself: base64url, at least as long as 32
 * bytes encode to. Its randomness is the Host's to supply. The Host reads
 * back only a saved secret that matches it.
 *
 * 日本語
 * Host が自分用に用意する秘密値です。base64url 形式で、少なくとも 32 バイトをエンコードした場合の長さが必要です。乱数を用意するのは Host の責任です。保存済みの秘密値を読み戻す場合も、Host はこの形式を満たすものだけを使います。
 */
export const AGENT_HOST_PROPOSED_SECRET_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;

export const AGENT_HOSTS_SCHEMA_VERSION = 1;
export const LOCAL_AGENT_RUNTIME_ID = 'local';

export interface AgentHost {
  id: string;
  name: string;
  secretHash: string;
  workspaceCwd: string;
  /**
   * Programs the Host offers. A protocol-v2 Host reports program ids
   * (`qwen` / `claude` / `codex`); records written by a v1 Host hold display
   * labels (`Qwen Code ACP`). Readers go through {@link hostOffersProgram},
   * which accepts both.
   *
   * 日本語
   * Host が提供するプログラムです。プロトコル v2 の Host は `qwen`、`claude`、`codex` などのプログラム ID を報告し、v1 のレコードは `Qwen Code ACP` などの表示ラベルを保持します。読み手はどちらの形式も受け付ける {@link hostOffersProgram} を使います。
   */
  providers: string[];
  /** What the Host's last v2 heartbeat probed on its PATH, installed or not. （インストール済みかどうかを問わず、直近の v2 ハートビートで Host が PATH 上を調べたプログラムの結果です。） */
  programs?: HostProgramProbe[];
  /** Host protocol version of the last heartbeat; absent means v1. （直近のハートビートで使った Host プロトコルの版です。省略時は v1 です。） */
  protocol?: number;
  createdAt: number;
  lastSeenAt?: number;
}

export type AgentHostView = Omit<AgentHost, 'secretHash'>;

export interface AgentHostEnrollment {
  tokenHash: string;
  expiresAt: number;
  supersedesHostId?: string;
  replacementHostId?: string;
}

export interface AgentHostsFile {
  schemaVersion: typeof AGENT_HOSTS_SCHEMA_VERSION;
  hosts: AgentHost[];
  enrollment?: AgentHostEnrollment;
}

/**
 * One external caller's permission to call one agent.
 *
 * Per agent, never per daemon: opening agent A says nothing about agent B, and
 * a grant in one direction confers nothing in the other. The secret is stored
 * only as a digest and never travels in a prompt, a tool argument or a log
 * line.
 *
 * 日本語
 * 特定の外部呼び出し元が 1 つのエージェントを呼べることを表す許可です。
 * 許可はエージェント単位で、デーモン全体には適用しません。A に対する許可は B に影響せず、逆方向の許可も与えません。秘密値はダイジェストだけを保存し、プロンプト、ツール引数、ログ行に含めません。
 */
export interface A2AGrant {
  callerId: string;
  agentId: string;
  secretHash: string;
  createdAt: number;
  /** Absent means it does not expire on its own; revocation still applies. （省略時は自動的には期限切れになりません。明示的な取り消しは引き続き有効です。） */
  expiresAt?: number;
}

export interface AgentWorkspaceState {
  schemaVersion: typeof AGENTS_SCHEMA_VERSION;
  workspaceId: string;
  /** External callers allowed in, and to which agent. Absent means none. （参加を許可された外部呼び出し元と、それぞれの対象エージェントです。省略時は許可なしです。） */
  callerGrants?: A2AGrant[];
}

export interface WorkspaceAgentsFile {
  schemaVersion: typeof AGENTS_SCHEMA_VERSION;
  agents: WorkspaceAgent[];
}

/** A program a runtime can run an agent with. （ランタイムがエージェントの実行に使えるプログラムです。） */
export type AgentProgram = 'qwen' | 'codex' | 'claude';

/**
 * How a host names each program in its advertised `providers`. The one table
 * the host, the daemon's validation and pickup all read.
 *
 * 日本語
 * Host が公開する `providers` で各プログラムをどう表記するかの対応表です。Host、デーモンの検証、実行の引き受けが同じ表を参照します。
 */
export const AGENT_PROGRAM_LABELS: Readonly<Record<AgentProgram, string>> = {
  qwen: 'Qwen Code ACP',
  codex: 'Codex CLI',
  claude: 'Claude Code ACP',
};

export function isAgentProgram(value: unknown): value is AgentProgram {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(AGENT_PROGRAM_LABELS, value)
  );
}

export function hostOffersProgram(
  host: {
    providers: readonly string[];
    programs?: ReadonlyArray<Pick<HostProgramProbe, 'program' | 'available'>>;
  },
  program: AgentProgram,
): boolean {
  // A v2 Host's probe is authoritative: it says what is installed now.
  //
  // 日本語
  // v2 Host の検出結果は、現在どのプログラムがインストールされているかの正式な情報源です。
  if (host.programs) {
    return host.programs.some(
      (probe) => probe.program === program && probe.available,
    );
  }
  // Tolerate both vocabularies: v1 records hold labels, v2 ones ids.
  //
  // 日本語
  // v1 のレコードに入っているラベルと、v2 の ID の両方を受け付けます。
  return (
    host.providers.includes(program) ||
    host.providers.includes(AGENT_PROGRAM_LABELS[program])
  );
}

/** Every program a Host offers, as ids. （Host が提供する全プログラムを、ID として返します。） */
export function hostAvailablePrograms(host: {
  providers: readonly string[];
  programs?: ReadonlyArray<Pick<HostProgramProbe, 'program' | 'available'>>;
}): AgentProgram[] {
  return (Object.keys(AGENT_PROGRAM_LABELS) as AgentProgram[]).filter(
    (program) => hostOffersProgram(host, program),
  );
}

/**
 * The coordinator's pinned answer for a Host credential it will not accept.
 *
 * A Host clears its stored credential and re-joins only on this exact body;
 * every other 401 — the bearer gate while the runtime is still starting, or
 * the routes being unmounted — is worth a retry. Both halves read this
 * constant so the coupling is a compile error rather than a string match.
 *
 * 日本語
 * Host の資格情報を受け付けない場合にコーディネーターが返す、あらかじめ定めた応答です。
 * Host が保存済みの資格情報を消去して参加し直すのは、この本文に完全一致した場合だけです。ランタイムの起動中に bearer 認証で返った場合やルートの解除中など、ほかの 401 は再試行します。双方が同じ定数を使い、対応のずれを実行時の文字列比較ではなくコンパイル時に検出します。
 */
export const AGENT_HOST_CREDENTIAL_REJECTED = 'Invalid Agent Host credential.';

export type WorkspaceAgentExecution =
  | {
      mode: 'local';
      /** Program on this machine; `qwen` when absent (session agents only). （このマシン上で使用するプログラムです。セッションエージェントの場合だけ、省略時に `qwen` を使います。） */
      provider?: AgentProgram;
    }
  | {
      mode: 'managed-host';
      hostIds: string[];
      /** The program to run on the host; the host's default when absent. （Host で実行するプログラムです。省略するとその Host の既定値を使います。） */
      provider?: AgentProgram;
    };

/**
 * A durable agent identity, scoped to one workspace.
 *
 * Identity instructions, model and scheduling policy live here. `agentType`
 * optionally supplies a reusable base definition; an Agent created in the
 * primary flow needs no second definition record.
 *
 * 日本語
 * 1 つのワークスペースに属する、永続的なエージェントの ID と設定です。
 * このエージェントの指示、モデル、スケジューリングの方針を保持します。必要なら `agentType` を通して再利用可能な基本定義を取り込めますが、通常の作成手順では別の定義レコードは不要です。
 */
export interface WorkspaceAgent {
  /** Stable id. Never reused, never derived from the name. （安定した ID です。再利用せず、名前から導出することもありません。） */
  id: string;
  /**
   * Display name and the token people and agents type after `@`. Unique
   * within a workspace, case-insensitively — mention routing has to be
   * unambiguous, and two agents named `Review` and `review` would make it a
   * coin flip.
   *
   * 日本語
   * 表示名であり、人やエージェントが `@` に続けて入力するトークンです。メンションの宛先が曖昧にならないよう、ワークスペース内では大文字・小文字を区別せず一意とします。`Review` と `review` を別々に登録すると宛先を一意に決められません。
   */
  name: string;
  /** Display and peer-discovery summary; never grants execution authority. （画面表示とほかのエージェントからの発見に使う要約です。実行権限を与えることはありません。） */
  description?: string;
  /** Hex colour (`#rrggbb`) for UI attribution. （UI 上でエージェントを識別するための 16 進カラーコード（`#rrggbb`）です。） */
  color?: string;
  /** Optional existing definition supplying a base persona. （基本のペルソナを提供する既存の定義です。省略できます。） */
  agentType?: string;
  /** Model override; absent inherits the workspace default. （モデルの上書き指定です。省略するとワークスペースの既定値を引き継ぎます。） */
  model?: string;
  /**
   * What this identity is told on top of its definition's prompt.
   *
   * Appended to the optional base definition at boot, so editing the Agent
   * reaches its next turn rather than only its next spawn.
   *
   * It cannot widen anything. The tool surface is derived from the linked
   * definition and applied after this, so instructions change what an agent is
   * for and never what it may do; see `buildSessionAgentToolConfig`.
   *
   * 日本語
   * 定義のプロンプトに追加して、このエージェントに伝える指示です。
   * 起動時に任意の基本定義の末尾へ追加するため、Agent を編集すると、次に作成し直すまで待たず、次のターンから変更が届きます。
   * 指示で権限を広げることはできません。利用可能なツールは紐付けた定義から決まり、この指示の後に適用されます。指示が変えるのはエージェントの役割であり、許可された操作ではありません。`buildSessionAgentToolConfig` を参照してください。
   */
  instructions?: string;
  /**
   * Absent or `true` = can be addressed. `false` keeps the identity and its
   * history but stops it taking new work, matching how a disabled scheduled
   * task stays on disk.
   *
   * 日本語
   * 省略または `true` なら宛先として指定できます。`false` にすると、無効化したスケジュール済みタスクがディスクに残るのと同様に、このエージェントと履歴は保持したまま、新しい作業の受付を停止します。
   */
  enabled?: boolean;
  createdAt: number;
  /**
   * Set when a person deletes this agent. The entry stays so every message it
   * wrote keeps its author, but it stops being addressable and reads
   * `offline`.
   *
   * 日本語
   * ユーザーがこのエージェントを削除したときに設定します。過去の発言の作者を保つためエントリは残りますが、宛先に指定できなくなり、状態は `offline` と表示されます。
   */
  retiredAt?: number;
  /** How many runs this agent may execute at once. Absent means 1. （エージェントが同時に処理できる実行数です。省略時は 1 です。） */
  maxConcurrentRuns?: number;
  /** Where this workspace-scoped identity may execute. Absent means local. （このワークスペースに属するエージェントを実行できる場所です。省略時はローカルです。） */
  execution?: WorkspaceAgentExecution;
}
