/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted（Managed Agent 用のホスト型ハーネス）で、ツール承認や
// ask_user_question の「人の判断待ち」になった Turn を、プロセス内に常駐させず一旦「パーク（park）」
// してセッションごと休止させられるか判定するための型と小さな関数群、および待機中 Turn の登録表。
// パークとは: 待機中の Turn を凍結（freeze）してセッションを suspend し、後で判断・取消・期限切れが
// 来たら任意のハーネスがコールドリカバリ（cold recovery）で同じ Turn を再開する仕組み
// （設計: docs/design/2026-11-21-managed-action-parking.md）。
// 主な利用箇所:
//   - ./hosted-harness-session/turn.ts, ./hosted-workspace-tool-turn.ts: 承認待ちに入るとき
//     registerHostedActionPark() で登録し、待機が終われば解除する。
//   - ./hosted-harness-session/session-suspension.ts: hostedActionParkRegistration() で候補を読み、
//     パーク可否（拒否理由 HostedActionParkRefusal）を判定。
//   - ./hosted-harness-session/session-open.ts / wake-scheduler.ts: コールドリカバリ側で同じ Shape 判定関数を使い、
//     「パークはできたのに回復は拒否される」というずれを防ぐ。

import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { isHostedConfigScopedOwner } from './hosted-hook-session.js';
import { isHostedDurableMcpOwner } from './hosted-mcp-session.js';
import type {
  HostedActionOptions,
  HostedApprovalSettings,
} from './hosted-tool-approval.js';

/** Why a continuation capture published no recovery plan for the wait. （継続（continuation）の捕捉が、その待機に対する回復計画を公開しなかった理由。） */
// 【補足】TypeScript の文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列で、
// 列挙値以外の文字列を代入するとコンパイルエラーになる。値は計測・ログで「なぜパークできないか」を示す。
export type HostedContinuationCaptureRefusal =
  | 'not_native_batch'
  | 'todo_batch'
  | 'no_runtime'
  | 'team_lead_profile'
  | 'hooks_activation_owner'
  | 'hooks_memory_batch'
  | 'hook_unsettled'
  | 'mcp_activation_owner'
  | 'unsupported_tool'
  | 'undigested_call'
  | 'plan_oversize';

/** Why cold recovery cannot resume an approval wait on this Session shape. （このセッション形態ではコールドリカバリが承認待ちを再開できない理由。） */
export type HostedApprovalResumeShapeRefusal =
  | 'mcp_activation_owner'
  | 'hooks_activation_owner'
  | 'no_tool_owner';

/** Why cold recovery cannot resume a command-step wait on this Session shape. （このセッション形態ではコールドリカバリがコマンドステップ待ちを再開できない理由。） */
export type HostedCommandStepResumeShapeRefusal =
  | 'extensions_disabled'
  | 'no_tool_owner';

// 【補足】パークを拒否する理由の総合ユニオン。上の 3 つのユニオンに、Turn 状態・ケイパビリティ・
// 入力の状態などに由来する理由を加えたもの。session-suspension.ts の actionParkCandidate() が返す。
export type HostedActionParkRefusal =
  | HostedContinuationCaptureRefusal
  | HostedApprovalResumeShapeRefusal
  | HostedCommandStepResumeShapeRefusal
  | 'turn_mismatch'
  | 'recovered_turn'
  | 'capability_not_advertised'
  | 'input_missing'
  | 'wake_owned'
  | 'other_unsettled_input'
  | 'action_not_requested'
  | 'no_continuation'
  | 'original_prompt_missing'
  | 'approval_selection_unavailable'
  | 'approval_mode_allows'
  | 'mcp_not_parkable';

// 【補足】待機中の Turn 1 件の登録情報。turn.ts / hosted-workspace-tool-turn.ts が承認待ちに入るときに
// 作成して登録する。
//   - promptId: 待機している Turn の ID（session.active.promptId と一致するか検証される）。
//   - options/settings: 承認 Action のオプションと承認設定（パーク証明書や回復で使う）。
//   - livePoll: 待機中に承認モードをポーリングしているか。globProfile: セッションのプロファイルが
//     `glob` を事前承認する検索/読み取りプロファイルか（承認モード再評価時に hostedApprovalAsks() へ渡す）。
//   - freeze: 待機を「起こさず・中断もせず」撤去する関数。成功時 true。パーク時に呼ばれる。
export interface HostedActionParkRegistration {
  readonly promptId: string;
  readonly options: HostedActionOptions;
  readonly settings?: HostedApprovalSettings;
  readonly livePoll: boolean;
  readonly globProfile: boolean;
  /** Set for a wait that can never park; it registers only to be counted. （決してパークできない待機に設定される。計数のためだけに登録される。） */
  readonly refusal?: HostedActionParkRefusal;
  freeze: () => boolean;
}

/**
 * The owner terms a saved native batch needs on a Hooks or MCP Session. Park
 * teardown keeps, and the next load recomputes, only a durable MCP owner and a
 * config-scoped one; any other owner's Runtime session may be released and
 * its id never recomputed. A Hook owner that borrows the MCP broker is the
 * MCP owner itself.
 *
 * 日本語
 * Hooks または MCP を持つセッションで、保存済みのネイティブバッチ（native batch）が必要とする所有者の条件。
 * パーク時の解体（teardown）で保持され、次回ロード時に再計算されるのは、永続的な MCP 所有者と
 * 設定スコープ（config-scoped）の所有者だけ。それ以外の所有者の Runtime セッションは解放され得て、
 * その ID は二度と再計算されない。MCP ブローカーを借用している Hook 所有者は、MCP 所有者そのものである。
 *
 * 【補足】所有者 ID は Runtime セッション ID で、接頭辞（DURABLE_MCP_OWNER_PREFIX /
 * CONFIG_SCOPED_OWNER_PREFIX）で種別を判定する（./hosted-mcp-session.ts, ./hosted-hook-session.ts）。
 * 戻り値 undefined は「所有者の観点では問題なし」。hooks と mcp が同じ ID のときは MCP 側の判定に委ねる。
 */
export function hostedNativeOwnerRefusal(owners: {
  readonly mcp?: string;
  readonly hooks?: string;
}): 'mcp_activation_owner' | 'hooks_activation_owner' | undefined {
  if (
    owners.mcp !== undefined &&
    !isHostedDurableMcpOwner(owners.mcp) &&
    !isHostedConfigScopedOwner(owners.mcp)
  )
    return 'mcp_activation_owner';
  if (
    owners.hooks !== undefined &&
    owners.hooks !== owners.mcp &&
    !isHostedConfigScopedOwner(owners.hooks)
  )
    return 'hooks_activation_owner';
  return undefined;
}

/**
 * The Session-shape terms cold recovery requires before it resumes an
 * approval continuation. Park eligibility reads the same terms, so a wait
 * never parks on a shape whose recovery would refuse it.
 *
 * 日本語
 * コールドリカバリが承認の継続（approval continuation）を再開する前に要求する、セッション形態の条件。
 * パークの可否判定も同じ条件を読むので、回復が拒否するような形態で待機がパークすることはない。
 *
 * 【補足】判定順: (1) Hooks/MCP 所有者の条件 (2) ツールの実行主体があるか — toolProfile と
 * brokerOptions の両方がある、または memory がある、のどちらかでなければ 'no_tool_owner'。
 * 引数 session は構造的型（必要なプロパティだけを持つオブジェクト型）なので、HostedSession 以外でも渡せる
 * （Java の名義的型付けと違い、形が合えば代入できる）。
 */
export function hostedApprovalResumeShapeRefusal(
  session: {
    readonly hooks?: { readonly broker: { readonly runtimeSessionId: string } };
    readonly mcp?: { readonly broker: { readonly runtimeSessionId: string } };
    readonly toolProfile?: string;
    readonly memory?: unknown;
  },
  brokerOptions: unknown,
): HostedApprovalResumeShapeRefusal | undefined {
  const owner = hostedNativeOwnerRefusal({
    mcp: session.mcp?.broker.runtimeSessionId,
    hooks: session.hooks?.broker.runtimeSessionId,
  });
  if (owner) return owner;
  if (!((session.toolProfile && brokerOptions) || session.memory))
    return 'no_tool_owner';
  return undefined;
}

/**
 * The Session-shape terms cold recovery requires before it resumes a saved
 * extension command-step plan. Unlike a native batch, a Hook catalog does not
 * stop it: the takeover recovery arm admits the plan with one.
 *
 * 日本語
 * 保存済みの拡張機能（extension）コマンドステップ計画をコールドリカバリが再開する前に要求する、セッション形態の条件。
 * ネイティブバッチと違い、Hook カタログがあっても妨げにならない: 引き継ぎ（takeover）回復の分岐は
 * Hook があってもその計画を受け入れる。
 *
 * 【補足】拡張機能が無効なら 'extensions_disabled'、toolProfile と brokerOptions が揃っていなければ
 * 'no_tool_owner'。session-suspension.ts / session-open.ts で承認版と使い分けられる。
 */
export function hostedCommandStepResumeShapeRefusal(
  session: {
    readonly extensions?: { readonly enabled: boolean };
    readonly toolProfile?: string;
  },
  brokerOptions: unknown,
): HostedCommandStepResumeShapeRefusal | undefined {
  if (!session.extensions?.enabled) return 'extensions_disabled';
  if (!(session.toolProfile && brokerOptions)) return 'no_tool_owner';
  return undefined;
}

// The value may capture its key's turn, so the registry itself must not keep a
// removed Session alive while its frozen promise remains pending.
// 値（登録情報）はキーである Turn をクロージャで捕捉し得るので、凍結された Promise が未決のままでも、
// 登録表そのものが削除済みのセッションを生かし続けてはならない。
// 【補足】そのため Map ではなく WeakMap を使う。WeakMap はキーを弱参照で持ち、キー（ManagedSession）が
// 他から参照されなくなれば GC で登録ごと回収される（Java の WeakHashMap に近い）。
const registrations = new WeakMap<
  ManagedSession,
  HostedActionParkRegistration
>();

// 【補足】登録（registration あり）または解除（undefined）。turn.ts / hosted-workspace-tool-turn.ts が
// 待機開始時に登録し、待機終了時（turn.ts では finally）に解除する。セッションごとに同時に 1 件だけ保持する。
export function registerHostedActionPark(
  session: ManagedSession,
  registration?: HostedActionParkRegistration,
): void {
  if (registration) registrations.set(session, registration);
  else registrations.delete(session);
}

// 【補足】現在の登録を取得する。session-suspension.ts がパーク候補の判定・凍結時の一致確認に使う。
export function hostedActionParkRegistration(
  session: ManagedSession,
): HostedActionParkRegistration | undefined {
  return registrations.get(session);
}
