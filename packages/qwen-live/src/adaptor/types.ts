/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The seam between the live orchestrator and a coding-agent backend.
 *
 * An adaptor owns one backend (a qwen serve daemon, an ACP agent, ...) and
 * exposes the small primitive set the orchestrator needs. Capability bits
 * describe what the backend can actually do so the orchestrator can degrade
 * per feature instead of branching on adaptor names.
 *
 * 日本語
 * ライブ・オーケストレーター（音声セッションの制御側）とコーディングエージェントのバックエンドとの境界（seam）。
 *
 * アダプターは 1 つのバックエンド（qwen serve デーモン、ACP エージェントなど）を所有し、
 * オーケストレーターが必要とする小さなプリミティブの集合を公開する。ケイパビリティ（capability）の
 * フラグはバックエンドが実際に何をできるかを表し、オーケストレーターがアダプター名で分岐するのではなく
 * 機能ごとに縮退（degrade）できるようにする。
 * 【補足】このファイルの役割: アダプター層の型定義のみ（実行コードなし）。実装は
 * qwen-code-adaptor.ts（qwen serve を REST/SSE で操作）と acp-adaptor.ts（ACP エージェントを子プロセスとして
 * JSON-RPC stdio で操作）。利用側は registry.ts、orchestrator/live-session.ts、permissions/permission-broker.ts など。
 * Java でいえば BackendAdaptor がインターフェース、BackendEvent が sealed interface + record 群に近い。
 */

/** Opaque backend session identity, scoped to the owning adaptor. （中身を意識せずに扱うバックエンドセッションの識別子。所有するアダプターの中でのみ意味を持つ） */
export interface BackendHandle {
  /** Adaptor-scoped stable id (for qwen serve: the session id). （アダプター内で安定した ID。qwen serve ではセッション ID） */
  readonly id: string;
  /** Identifies the owning adaptor (e.g. 'qwen-code'). （所有するアダプターの名前。例: 'qwen-code'。registry.adaptorFor() の検索キー） */
  readonly adaptor: string;
}

// 【補足】バックエンドの能力フラグ。オーケストレーターはこれを見て機能を有効化／縮退する。
export interface BackendCapabilities {
  /** Whether an in-flight turn can accept an appended instruction. （実行中のターンに追加指示を受け付けられるか。native=割り込み可、queued=次のターンとして待機、none=不可） */
  steering: 'native' | 'queued' | 'none';
  /** Whether handoff prompts may carry image attachments. （引き継ぎプロンプトに画像を添付できるか） */
  imageInput: boolean;
  /** Whether permission requests surface as events and accept votes. （権限要求がイベントとして届き、許可/拒否の投票を受け付けるか） */
  permissionForwarding: boolean;
  /** Whether the backend can push speech-worthy messages mid-turn. （ターンの途中で読み上げるべきメッセージを能動的に送れるか） */
  proactiveSpeak: boolean;
  /** Whether the backend enumerates existing sessions. （既存セッションの一覧を取得できるか） */
  // 【補足】eventDelivery: イベントの届き方（stream=常時ストリーム、per-turn=ターンごと、poll=ポーリング、reply-only=応答のみ）。
  sessionList: boolean;
  eventDelivery: 'stream' | 'per-turn' | 'poll' | 'reply-only';
}

// 【補足】listSessions() が返すセッション概要。state はバックエンドから見たセッションの状態。
export interface SessionSummary {
  handle: BackendHandle;
  label?: string;
  cwd?: string;
  state: 'idle' | 'busy' | 'closed' | 'unknown';
}

/** Receipt returned by prompt(): the task was accepted, not completed. （prompt() の受領証。タスクが「受け付けられた」ことを示し、「完了した」ことではない） */
export interface PromptReceipt {
  status: 'accepted' | 'queued' | 'rejected';
  /** Correlates later turn events with this prompt (qwen serve: promptId). （後続のターンイベントをこのプロンプトと対応付ける。qwen serve では promptId） */
  jobRef?: string;
  /** Human note for the realtime model to relay ("queue full", ...). （リアルタイム音声モデルがユーザーに伝えるための説明文。例: "queue full"） */
  note?: string;
  /** For steering: the instruction joined the currently running turn. （ステアリング用: 指示が実行中のターンに合流したか） */
  joinedActiveTurn?: boolean;
  /** Exact acknowledgement id later associated by a turn_joined event. （後で turn_joined イベントと対応付けられる受領 ID） */
  joinedMessageId?: string;
}

// 【補足】プロンプトの構成要素。type をキーにした判別可能なユニオン型（discriminated union）で、
// `if (block.type === 'image')` と分岐すると TypeScript が mimeType/data の存在を自動で絞り込む。
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: Uint8Array; name?: string };

// 【補足】権限要求の選択肢の大分類（続行・拒否・その他）。
export type PermissionOptionKind = 'proceed' | 'reject' | 'other';

export interface PermissionOption {
  optionId: string;
  label?: string;
  kind: PermissionOptionKind;
  /**
   * Grant breadth, from the wire's structured kind (`allow_once` vs
   * `allow_always`, `reject_once` vs `reject_always`). A bare voice
   * "allow" must take the narrowest ('once') option on offer instead of
   * persisting an always-allow rule. Absent when the backend gave no
   * signal.
   *
   * 日本語
   * 許可の範囲。ワイヤ（通信データ）上の構造化された種別（`allow_once` と `allow_always`、
   * `reject_once` と `reject_always`）に由来する。音声で単に「許可」と言われた場合は、
   * 常時許可ルールを永続化するのではなく、提示された中で最も狭い（'once'）選択肢を選ばなければならない。
   * バックエンドが情報を示さなかった場合は省略される。
   */
  escalation?: 'once' | 'always';
}

// 【補足】アダプターが events() で流す正規化済みイベント。バックエンドごとの差異（SSE / ACP 通知）を
// この共通形式に変換してオーケストレーターに渡す。主な流れ:
// turn_started →（activity / progress / permission_request / permission_resolved）→ turn_complete または turn_error。
// turn_joined はステアリングで実行中ターンに合流した指示の確認、speak は読み上げ要求、session_closed は終了通知。
export type BackendEvent =
  | { type: 'turn_started'; jobRef?: string }
  | { type: 'turn_joined'; messageId: string; jobRef: string }
  | {
      type: 'activity';
      jobRef?: string;
      kind: 'message' | 'plan' | 'tool';
      text: string;
    }
  | { type: 'progress'; jobRef?: string; summary: string }
  | { type: 'speak'; text: string }
  | {
      type: 'permission_request';
      /** Backend turn that is blocked on this vote, when known. （この投票待ちでブロックされているバックエンドのターン。分かる場合のみ） */
      jobRef?: string;
      requestId: string;
      title: string;
      options: readonly PermissionOption[];
      payload?: unknown;
    }
  | {
      type: 'permission_resolved';
      requestId: string;
      /** True when this daemon's own vote settled it (vs WebShell etc.). （このデーモン自身の投票で決着したなら true。WebShell など他のクライアントが決めた場合は false） */
      byUs: boolean;
    }
  | { type: 'turn_complete'; jobRef?: string; summary: string; detail?: string }
  | { type: 'turn_error'; jobRef?: string; error: string }
  | { type: 'session_closed' };

// 【補足】権限要求への回答と、cancelJob() の結果を表すリテラル型のユニオン（Java の enum に相当）。
export type PermissionDecision = 'allow' | 'deny' | 'cancel';

export type CancelJobResult = 'stopping' | 'stopped' | 'not_found';

// 【補足】各バックエンドが実装するインターフェース。cancelJob? のように末尾に ? が付くメソッドは
// 任意実装（オプショナル）で、呼び出し側は存在を確認してから使う（live-session.ts 参照）。
export interface BackendAdaptor {
  readonly name: string;

  capabilities(): BackendCapabilities;

  /**
   * Verify the backend is reachable and supports what this adaptor needs.
   * Throws a descriptive error when it does not — fail fast at daemon start.
   *
   * 日本語
   * バックエンドに到達でき、このアダプターに必要な機能をサポートしているかを確認する。
   * そうでなければ説明的なエラーを投げる（デーモン起動時に早期に失敗させる）。
   */
  preflight(): Promise<void>;

  createSession(opts?: {
    cwd?: string;
    label?: string;
  }): Promise<BackendHandle>;

  listSessions(): Promise<SessionSummary[]>;

  /**
   * Submit one turn. Resolves as soon as the backend admits the prompt.
   * When `steer` is set and the session is busy, the adaptor attempts a
   * mid-turn injection first and reports the outcome in the receipt.
   *
   * 日本語
   * 1 ターンを投入する。バックエンドがプロンプトを受け付けた時点で resolve する（完了を待たない）。
   * `steer` が指定されセッションが実行中の場合、アダプターはまずターン途中への割り込みを試み、
   * その結果を受領証（receipt）で報告する。
   */
  prompt(
    handle: BackendHandle,
    blocks: readonly ContentBlock[],
    opts?: { steer?: boolean },
  ): Promise<PromptReceipt>;

  /** Long-lived normalized event stream for one session. （1 セッション分の長寿命な正規化済みイベントストリーム。for await で消費し、signal で購読を止める） */
  events(
    handle: BackendHandle,
    opts?: { signal?: AbortSignal },
  ): AsyncIterable<BackendEvent>;

  /** True when the session currently has an active turn. （セッションに実行中のターンがあれば true） */
  isBusy(handle: BackendHandle): boolean;

  cancel(handle: BackendHandle): Promise<void>;

  /** Cancel only this ref; unknown refs must never cancel a different turn. （この jobRef のターンだけをキャンセルする。未知の ref で別のターンを誤ってキャンセルしてはならない） */
  cancelJob?(handle: BackendHandle, jobRef: string): Promise<CancelJobResult>;

  respondPermission(
    handle: BackendHandle,
    requestId: string,
    decision: PermissionDecision,
  ): Promise<'delivered' | 'already_resolved'>;

  close(): Promise<void>;
}
