/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Layered resolution of `security.crossSessionInbound`.
 *
 * Trusted scopes win first-hit; the repository's own file may only tighten.
 * Without the tighten-only rule a checked-in `.qwen/settings.json` could
 * downgrade a user's `hold` to `accept` for anyone who clones the repo, which is
 * exactly the escalation this setting exists to prevent.
 *
 * The local project file is trusted rather than treated as repo-shared,
 * because `settings.local.json` is the reader's own per-project override and is
 * not what a repository ships to whoever clones it. This is the same trust line
 * `permissions/autoModeClassifierInit.ts` draws when it reads the user and local
 * files but pointedly not the project one. Grouping it with the project file
 * had two costs: a user who set `hold` globally could not relax it for a single
 * project, and their own `hold` was attributed to the repository, which made
 * `inbound-policy.ts` ask per message instead of honouring it as the standing
 * instruction it was.
 *
 * The trust gate on that scope is not optional. `LoadedSettings` projects an
 * untrusted `project` to empty but leaves `local` as read from disk
 * (`settings.ts:355-361`), so every direct reader applies the gate itself —
 * `mergeSettings` and `getExplicitLoadingPhrasesMode` both do. Reading `local`
 * without it would let an untrusted project loosen the policy, which is the
 * regression this whole rule exists to prevent.
 *
 * The `accept` baseline the comparison falls back to when no trusted scope spoke
 * is a stand-in, not the real default: with nothing configured the gate uses
 * permission-mode parity, which can itself decide `hold` or `refuse`. So a repo
 * value that compares as "tightening" here is not always tightening in fact —
 * `core/messaging/inbound-policy.ts` is what makes a repo-sourced hold ask
 * rather than park, precisely because this comparison cannot tell.
 */
// `security.crossSessionInbound` を複数の設定層から解決する。
// 信頼済みのスコープでは最初に見つかった設定を採用し、リポジトリの共有ファイルには方針を厳しくする変更だけを認める。
// リポジトリの共有設定 `.qwen/settings.json` が、クローンした
// 利用者の `hold` を意に反して `accept` に緩めないようにする。
// 設定を厳しくする変更だけを認める規則は、その権限の拡大を防ぐためにある。
// リポジトリの共有設定と違い、`settings.local.json` は
// 利用者自身がプロジェクトごとに置く設定で、クローン先に
// は配布されない。したがってローカル設定は信頼側に置く。
// `permissions/autoModeClassifierInit.ts` が
// ユーザーとローカルのファイルだけを読むのと同じ線引きである。
// 共有設定とまとめると、全体の `hold` を 1 プロジェクトだけで
// 緩和できないうえ、利用者自身の `hold` までリポジトリ由来と
// みなされ、`inbound-policy.ts` がメッセージごとに
// 確認してしまう。
// このスコープを使う前の信頼判定は必須。`LoadedSettings` は
// 未信頼の `project` を空にするが、`local` はディスクの
// 値を保持する（`settings.ts:355-361`）。
// `mergeSettings` と `getExplicitLoadingPhrasesMode` も
// 含め、値を直接読む側でそれぞれ確認する。これは、未信頼のローカル設定が
// 方針を緩めてしまう不具合を防ぐためである。
// 信頼済みの各層に指定がなければ、比較のために仮の基準値 `accept` を使う。
// 実際の既定値は権限モードに従い、`hold`
// や `refuse` にもなり得る。この比較だけでリポジトリ側の
// 値が実際にも厳しくなるとは断定できない。
// そのため `core/messaging/inbound-policy.ts` は、
// リポジトリ由来の保留を黙って待たせず、利用者に確認する。
//
// 【補足】このファイルの役割: 他セッションから届くメッセージ（クロスセッション受信）の扱いを決める
// 設定 `security.crossSessionInbound`（accept = 受け入れ / hold = 保留 / refuse = 拒否）を、
// flag・local・user・project の各設定層から決定する。主な呼び出し元は
// startup/crossSessionMessaging.ts（起動時の受信方針の決定）と ui/commands/peersCommand.ts（`/peers` 表示）。
// 解決結果の source（'user' | 'repo'）は core/messaging/inbound-policy.ts に渡り、
// リポジトリ由来の hold かどうかで挙動が変わる。
// 【補足】上の英語コメント中の `settings.ts:355-361` は、基準コミット時点では
// getExplicitLoadingPhrasesMode() 付近を指しており、行番号は古くなっている可能性がある【推測】。

import {
  INBOUND_SEVERITY,
  type CrossSessionInbound,
  type CrossSessionInboundSource,
} from '@qwen-code/core';
import type { LoadedSettings, SettingsFile } from './settings.js';
import type { Settings } from './settingsSchema.js';

// 【補足】設定値として受け付ける文字列。これ以外（型違い・タイプミス）は「未指定」として扱う。
const VALID_VALUES: readonly string[] = ['accept', 'hold', 'refuse'];

/** Human-facing scope label, used by `/peers` to name the file to edit. */
// `/peers` が編集先のファイルを案内するために使う、利用者向けのスコープ名。
export type CrossSessionInboundScope =
  | 'flag'
  | 'user'
  | 'project'
  | 'local';

// 【補足】解決結果。policy（方針）に加えて、どの層・どのファイルから来たかを保持する。
export interface ResolvedCrossSessionInboundSetting {
  policy: CrossSessionInbound;
  /** Coarse trust class consumed by core for hold attribution. */
  // 保留の出所を判定するために Core が使う、大まかな信頼区分。
  source: CrossSessionInboundSource;
  /** Precise scope, for telling the user which file to change. */
  // 利用者に変更先のファイルを伝えるための正確なスコープ。
  scope: CrossSessionInboundScope;
  /** Path of the file that set it, when the scope has one. */
  // 値を設定したファイルのパス。ファイルを持つスコープの場合だけ。
  path?: string;
}

// 【補足】1 つの設定層から値を取り出し、有効な値なら CrossSessionInbound 型として返す。
// `settings?.security?.crossSessionInbound` はオプショナルチェーンで、途中が undefined でも例外にならない。
function readScope(settings: Settings | undefined): CrossSessionInbound | undefined {
  const value = settings?.security?.crossSessionInbound;
  return typeof value === 'string' && VALID_VALUES.includes(value)
    ? (value as CrossSessionInbound)
    : undefined;
}

// 【補足】設定ファイル 1 つ分を解決結果の形にまとめる。値が無ければ undefined。
// `...(cond ? { path } : {})` は条件付きでプロパティを追加するスプレッド構文の慣用句
// （path が無いときはキー自体を作らない）。
function describe(
  file: SettingsFile | undefined,
  scope: CrossSessionInboundScope,
  source: CrossSessionInboundSource,
): ResolvedCrossSessionInboundSetting | undefined {
  const policy = readScope(file?.settings);
  if (policy === undefined) return undefined;
  return {
    policy,
    source,
    scope,
    ...(file?.path ? { path: file.path } : {}),
  };
}

/**
 * Resolves the effective inbound policy along with where it came from, or
 * undefined when no scope sets one (in which case the caller falls back to
 * permission-mode parity).
 *
 * The scope travels with the value because a repository setting can override a
 * user's own choice by design, and without attribution that user has no way to
 * discover why their setting is being ignored.
 */
// 実効的な受信方針とその出所を返す。どのスコープにも指定が
// なければ undefined を返し、呼び出し元は権限モードに
// 応じて判断する。
// リポジトリ側の設定が利用者自身の選択に優先する場合がある設計なので、
// 値と一緒にスコープを渡す。出所がなければ、利用者には自分の
// 設定が適用されない理由が分からない。
export function resolveCrossSessionInbound(
  loadedSettings: LoadedSettings,
): ResolvedCrossSessionInboundSetting | undefined {
  let resolved: ResolvedCrossSessionInboundSetting | undefined;

  // Trusted scopes: the first one that expresses an opinion wins outright.
  // Ordered as the rest of the codebase orders them — flag, then this project's
  // personal override, then the user-wide default.
  // 信頼済みのスコープでは、最初に見つかった明示的な設定をそのまま採用する。
  // 他の設定処理と同じく、フラグ、プロジェクトごとの個人設定、
  // ユーザー全体の既定値の順で調べる。
  // 【補足】local は isTrusted（フォルダーが信頼済み）の場合だけ候補にする。
  // 第 3 引数の 'user' は「利用者自身の設定」という信頼区分（source）で、project だけが 'repo' になる。
  for (const candidate of [
    describe(loadedSettings.flag, 'flag', 'user'),
    loadedSettings.isTrusted
      ? describe(loadedSettings.local, 'local', 'user')
      : undefined,
    describe(loadedSettings.user, 'user', 'user'),
  ]) {
    if (candidate) {
      resolved = candidate;
      break;
    }
  }

  // The repository's shared file: honoured only when strictly more restrictive.
  // リポジトリの共有ファイルは、方針を明確に厳しくする場合だけ採用する。
  // 【補足】INBOUND_SEVERITY は accept=0 < hold=1 < refuse=2 の厳しさの数値（core/messaging/inbound-policy.ts）。
  // 例: user が hold、project が accept → project は緩めるので無視され hold のまま。
  //     user が未指定、project が hold → 仮の基準 accept より厳しいので project の hold を採用。
  const project = describe(loadedSettings.project, 'project', 'repo');
  if (
    project &&
    INBOUND_SEVERITY[project.policy] >
      INBOUND_SEVERITY[resolved?.policy ?? 'accept']
  ) {
    resolved = project;
  }

  return resolved;
}
