/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * このデーモンが提供する外部向けの仕様を固定します（計画 P1）。
 * A2A の仕様は継続的に更新されるので、このファイルでデーモンが使う版を明示し、「A2A 互換」を検証できるようにします。各定数は説明文から推定せず、仕様書と `@a2a-js/sdk@1.1.0` の型宣言を確認しました。両者が異なる場合は、実際のクライアントがリンクする SDK を優先します。
 * ここではネットワーク通信を行いません。トランスポート層が使う語彙を独立させ、対応関係だけを検証できます。
 * セッションのマルチエージェント設計（docs/plans/2026-10-05-session-multi-agent-redesign.md）では、A2A の `Task` 1 件は、デーモンが呼び出し元用に作成したチャットセッション内でのエージェントの実行 1 回に対応します。A2A の `contextId` はそのチャットセッションの ID です。同じ `contextId` で次のメッセージを送ると、そのセッションで別の実行が始まり、エージェント自身のセッションとその記憶が引き継がれます。
 * @fileoverview The frozen external contract (plan P1).
 *
 * A2A is a rolling document; this file is the version of it this daemon speaks,
 * pinned so that "A2A-compatible" means something checkable. Every constant
 * here was read from the specification and from `@a2a-js/sdk@1.1.0`'s own
 * type declarations, not inferred from prose — where the two disagree the SDK
 * wins, because it is what a real client links against.
 *
 * Nothing here talks to the network. It is the vocabulary the transport layer
 * is held to, kept separate so the mapping can be exercised without it.
 *
 * The unit mapping (session multi-agent, see
 * docs/plans/2026-10-05-session-multi-agent-redesign.md): an A2A `Task` is ONE
 * agent run inside a chat session the daemon created for the caller, and the
 * A2A `contextId` is that chat session's id. A further message with the same
 * `contextId` is another run in the same session, so the agent's native
 * session — and what it remembers — carries over.
 */

import type { SessionAgentRunStatus } from '../session-agents/contract.js';
import { neutralizeMentions } from './mentions.js';
import { isValidAgentName } from './store.js';
import type { WorkspaceAgent } from './types.js';

/**
 * Wire version, sent and matched in the `A2A-Version` header. `Major.Minor`
 * only: the specification says patch versions SHOULD NOT appear in requests,
 * responses or Agent Cards.
 *
 * 日本語
 * `A2A-Version` ヘッダーで送信・照合する通信プロトコルの版です。形式は `Major.Minor` のみです。仕様では、リクエスト、レスポンス、Agent Card にパッチ番号を含めるべきではない（SHOULD NOT）とされています。
 */
export const A2A_PROTOCOL_VERSION = '1.0';

/**
 * The one binding this daemon implements.
 *
 * The spec defines three (`JSONRPC`, `GRPC`, `HTTP+JSON`) and mandates none.
 * JSON-RPC is chosen because the daemon is already an Express app and
 * `@a2a-js/sdk` ships `./server/express` for exactly this shape — gRPC would
 * add `@grpc/grpc-js` and `@bufbuild/protobuf` as runtime peers for no
 * capability we need. Advertised in `AgentInterface.protocolBinding`.
 *
 * 日本語
 * このデーモンが実装する唯一のプロトコルバインディングです。
 * 仕様は `JSONRPC`、`GRPC`、`HTTP+JSON` の 3 つを定義しますが、どれも必須ではありません。デーモンはもともと Express アプリで、`@a2a-js/sdk` がこの用途向けに `./server/express` を提供しているため JSON-RPC を選びました。gRPC を使うと、必要な機能が増えないまま `@grpc/grpc-js` と `@bufbuild/protobuf` が実行時のピア依存に加わります。採用した方式は `AgentInterface.protocolBinding` で公開します。
 */
export const A2A_TRANSPORT_BINDING = 'JSONRPC';

/** Where the unauthenticated Agent Card is published (RFC 8615). （認証不要で参照できる Agent Card の公開場所です（RFC 8615）。） */
export const A2A_AGENT_CARD_PATH = '.well-known/agent-card.json';

/** Response content type for the HTTP+JSON binding and push payloads. （HTTP+JSON バインディングとプッシュ通知のペイロードに使うレスポンスのコンテンツタイプです。） */
export const A2A_CONTENT_TYPE = 'application/a2a+json';

/**
 * Our protocol extension, declared in `AgentCapabilities.extensions`.
 *
 * A2A has nowhere in its data model for the two things worth carrying across
 * the boundary, so both ride here rather than being smuggled into a field
 * that means something else:
 *
 *   - the local run status, which tells a caller seeing `INPUT_REQUIRED`
 *     whether more input would help (it would not for `awaiting_approval`:
 *     only the workspace owner can answer a tool approval);
 *   - token usage, which A2A 1.0 does not model at all.
 *
 * `required: false` when declared: a client that ignores the extension still
 * gets correct Task and Message semantics, it just cannot see the extras.
 *
 * 日本語
 * `AgentCapabilities.extensions` で宣言する独自のプロトコル拡張です。
 * A2A の標準データモデルに項目がない次の情報を、この拡張で伝えます。
 * - ローカルの実行状態。`INPUT_REQUIRED` を受けた呼び出し元が、追加入力で先に進めるかを判断できます。`awaiting_approval` の場合はワークスペースの所有者だけがツール呼び出しを承認でき、追加の入力では解決しません。
 * - トークン使用量。A2A 1.0 にはこれを表す項目がありません。
 * 拡張は `required: false` として宣言します。拡張を無視するクライアントも Task と Message を標準どおり扱えますが、追加情報は表示できません。
 */
export const QWEN_A2A_EXTENSION_URI =
  'https://qwenlm.github.io/qwen-code/a2a/workspace-agents/v1';

/**
 * A2A task states, spelled as the SDK's `TaskState` enum spells them.
 *
 * Kept as our own union rather than importing the SDK enum: this package must
 * not take a runtime dependency on the transport layer, and the mapping below
 * is the thing worth testing, not the enum's numbering.
 *
 * 日本語
 * A2A のタスク状態を SDK の `TaskState` 列挙型と同じ表記で定義します。
 * このパッケージがトランスポート層に実行時依存を持たないよう、SDK の列挙型はインポートせず独自の共用体型を使います。検証すべきなのは以下の対応関係であり、列挙値の番号ではありません。
 */
export type A2ATaskState =
  | 'TASK_STATE_SUBMITTED'
  | 'TASK_STATE_WORKING'
  | 'TASK_STATE_INPUT_REQUIRED'
  | 'TASK_STATE_AUTH_REQUIRED'
  | 'TASK_STATE_COMPLETED'
  | 'TASK_STATE_FAILED'
  | 'TASK_STATE_CANCELED'
  | 'TASK_STATE_REJECTED';

/** States after which a task never changes again. （タスクが一度達するとそれ以降は状態が変わらない、終端状態です。） */
export function isTerminalA2ATaskState(state: A2ATaskState): boolean {
  return (
    state === 'TASK_STATE_COMPLETED' ||
    state === 'TASK_STATE_FAILED' ||
    state === 'TASK_STATE_CANCELED' ||
    state === 'TASK_STATE_REJECTED'
  );
}

/**
 * Session agent run status → A2A task state.
 *
 * `awaiting_approval` maps to `INPUT_REQUIRED`: the run is not progressing
 * and a person has to unblock it. That person is the workspace owner, who
 * answers the tool approval in the chat session in WebShell; the A2A caller
 * cannot, and sending more input does not answer it. `localStatus` in the
 * extension metadata tells the two apart.
 *
 * `offline` (the runtime that held the run went away) is a failure from the
 * caller's side: the run will not resume.
 *
 * 日本語
 * セッションエージェントの実行状態を A2A のタスク状態に対応付けます。
 * `awaiting_approval` は `INPUT_REQUIRED` です。処理を再開するには人の操作が必要で、WebShell のチャットセッションでワークスペースの所有者がツールを承認します。A2A の呼び出し元は回答できず、入力を追加しても承認の代わりにはなりません。拡張メタデータの `localStatus` で、一般の入力待ちと区別します。
 * 実行を保持していたランタイムが失われた `offline` は、呼び出し元から見れば失敗です。その実行は再開しません。
 */
export function toA2ATaskState(status: SessionAgentRunStatus): A2ATaskState {
  switch (status) {
    case 'queued':
      return 'TASK_STATE_SUBMITTED';
    case 'running':
      return 'TASK_STATE_WORKING';
    case 'awaiting_approval':
      return 'TASK_STATE_INPUT_REQUIRED';
    case 'completed':
      return 'TASK_STATE_COMPLETED';
    case 'failed':
    case 'offline':
      return 'TASK_STATE_FAILED';
    case 'cancelled':
      return 'TASK_STATE_CANCELED';
    default: {
      // Exhaustiveness: a new run status must decide what it looks like to a
      // caller, rather than silently arriving as some default.
      //
      // 日本語
      // すべての実行状態を明示的に扱います。新たな状態を追加するときは、呼び出し元に
      // どの状態として見せるかを決め、暗黙の既定値を使わないようにします。
      const unreachable: never = status;
      throw new Error(`Unmapped run status: ${String(unreachable)}`);
    }
  }
}

/**
 * The idempotency key for an inbound external submission.
 *
 * The protocol offers only a client-minted `messageId`, so the server scopes
 * it: the same id from a different authenticated caller, or aimed at a
 * different agent, is a different request. Without the scope one caller could
 * collide with — or deliberately shadow — another's submission by reusing an
 * id it can see or guess.
 *
 * Must be persisted before the work is started. A key written afterwards
 * cannot answer the question it exists for, which is whether a retry arriving
 * mid-acceptance is the same request; and comparing a stored key against a
 * differing body is what makes "same key, different content" a refusal
 * rather than a silent overwrite.
 *
 * 日本語
 * 外部から届く依頼の冪等性キーです。
 * プロトコルが提供するのはクライアントが発行した `messageId` だけなので、サーバーは認証済みの呼び出し元と対象エージェントを含めて識別します。呼び出し元またはエージェントが異なれば、同じ ID でも別の依頼です。
 * キーは作業の開始前に永続化し、受付の途中で再試行されても同じ依頼かを識別できるようにします。保存したキーと本文も照合し、同じキーで内容が異なる場合は上書きせず拒否します。
 */
export function externalRequestKey(input: {
  /** Stable id of the authenticated caller, from the transport's auth. （トランスポートの認証で確認した呼び出し元の、安定した ID です。） */
  callerId: string;
  /** The local agent the work is aimed at. （この作業の宛先となるローカルエージェントです。） */
  targetAgentId: string;
  /** `Message.messageId` as the caller minted it. （呼び出し元が発行した `Message.messageId` です。） */
  messageId: string;
}): string {
  const { callerId, targetAgentId, messageId } = input;
  if (!callerId || !targetAgentId || !messageId) {
    throw new Error(
      'An external request key needs a caller, a target agent and a message id',
    );
  }
  // Length-prefixed rather than delimiter-joined: ids are opaque strings from
  // outside, and a caller able to put the separator inside one could otherwise
  // produce another caller's key.
  //
  // 日本語
  // 外部由来で内部構造を前提にできない ID なので、各フィールドの長さを明示する形式でキーを構成します。
  return [callerId, targetAgentId, messageId]
    .map((part) => `${part.length}:${part}`)
    .join('');
}

/** U+2060 WORD JOINER: invisible, and not a letter or digit. （U+2060 WORD JOINER は不可視で、字母にも数字にも分類されません。） */
const WORD_JOINER = '⁠';

/**
 * The chat-session post an external message becomes.
 *
 * A grant names one agent, so an external caller addresses that agent only:
 * the post is `@<agent> <text>`, and every `@name` in the text that would
 * address someone in `addressable` (the workspace's agents and squads) gets
 * a word joiner after the `@`. That is the mention parser's own grammar, so
 * what it would resolve is exactly what is neutralized; any other `@word`
 * (`@media`, `@scope/pkg`, an email address) is posted as written.
 *
 * 日本語
 * 外部メッセージから作成するチャットセッションへの投稿です。
 * 権限付与の対象はエージェント 1 件なので、投稿の宛先はそのエージェントだけです。`@<agent> <text>` の形式で投稿し、本文にある`addressable` に含まれるエージェントやスクワッドへの参照は、追加の宛先として扱わないよう、メンションパーサーと同じ文法で処理します。`@media`、`@scope/pkg`、メールアドレスなど、もともとメンションではないテキストはそのまま投稿します。
 */
export function a2aMentionText(
  agentName: string,
  text: string,
  addressable: readonly WorkspaceAgent[],
): string {
  if (!isValidAgentName(agentName)) {
    throw new Error(`Invalid agent name: ${JSON.stringify(agentName)}`);
  }
  return `@${agentName} ${neutralizeMentions(text, addressable, WORD_JOINER)}`;
}

/** Everything the extension publishes about a task, for `Task.metadata`. （拡張が `Task.metadata` で公開する、タスクに関する全情報です。） */
export interface QwenA2ATaskMetadata {
  /**
   * The local run status. Distinguishes `awaiting_approval` (the workspace
   * owner must approve a tool call) from other `INPUT_REQUIRED` causes, and
   * `offline` from `failed`. Absent once the run is no longer tracked.
   *
   * 日本語
   * ローカルの実行状態です。ワークスペースの所有者によるツール承認を待つ `awaiting_approval` と、ほかの理由による `INPUT_REQUIRED` を区別します。`offline` と `failed` の区別にも使います。実行の追跡を終えた後はこの項目を含めません。
   */
  localStatus?: SessionAgentRunStatus;
  /** Why the run failed, when it did. （実行が失敗した場合の理由です。） */
  error?: string;
  /** Absent when this daemon has no figure; never reported as 0 for unknown. （デーモンが数値を得られない場合は省略します。不明な値を 0 として報告しません。） */
  tokensUsed?: number;
}
