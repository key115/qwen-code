/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション間メッセージング（cross-session messaging）が
// 「このセッションで有効か」「無効ならどの設定スコープ/起動フラグが原因か」を判定する純粋関数群。
// 判定ロジックを 1 か所に集約し、対話 UI（packages/cli/src/ui/startInteractiveUI.tsx）、
// ACP エージェント（acp-integration/acpAgent.ts）、`/peers` コマンド（ui/commands/peers-command.ts）
// の間で「オン」の意味がずれないようにしている。
// 引数の型は LoadedSettings 全体ではなく必要な形だけを書いた構造的型なので、テストでは小さなオブジェクトを渡せる。

import { isDeepStrictEqual } from 'node:util';

/**
 * What the `agents.crossSessionMessaging` setting says — not the whole
 * answer to whether this session takes part, which is
 * {@link isCrossSessionMessagingActive}.
 *
 * On unless the user turned it off. The schema defaults the setting to
 * `true`, but merged settings carry only what some scope actually wrote,
 * so an unset key reaches every reader as `undefined` and has to be read
 * as the default here rather than as "off". Anything that is not a
 * boolean fails closed: a value the reader does not recognize must not
 * open a socket, which is also the rank `WORKSPACE_TIGHTEN_ONLY_SETTINGS`
 * gives it.
 *
 * 日本語
 * `agents.crossSessionMessaging` 設定が何と言っているか — ただしこのセッションが参加するかどうかの
 * 最終的な答えではない（それは {@link isCrossSessionMessagingActive}）。
 *
 * ユーザーがオフにしない限りオン。スキーマ上の既定値は `true` だが、マージ済み設定には
 * いずれかのスコープが実際に書いた値しか載らないため、未設定のキーはどの読み手にも
 * `undefined` として届く。よってここでは「オフ」ではなく既定値として読む必要がある。
 * boolean 以外の値はフェイルクローズ（fail closed＝安全側でオフ）: 読み手が理解できない値で
 * ソケットを開いてはならない。これは `WORKSPACE_TIGHTEN_ONLY_SETTINGS` が与える順位とも一致する。
 */
export function isCrossSessionMessagingEnabled(
  settings: { agents?: { crossSessionMessaging?: unknown } } | undefined,
): boolean {
  const value = settings?.agents?.crossSessionMessaging;
  return value === undefined || value === true;
}

/**
 * The two session-level suppressions, read off the `Config` that already
 * carries them. Both calls are optional because a reader's config may be
 * absent (`CommandContext['services']['config']` is `Config | null`) or a
 * test double that models neither flag; a config that cannot answer is
 * treated as not suppressing, which is what such a reader sees on `main`.
 *
 * 日本語
 * セッション単位の 2 つの抑止（suppression）を、それらを既に保持している `Config` から読む。
 * 読み手の config が存在しないこと（`CommandContext['services']['config']` は `Config | null`）や、
 * どちらのフラグもモデル化していないテストダブルであることがあるため、両メソッドともオプショナル。
 * 答えられない config は「抑止していない」とみなす（そうした読み手が `main` で見る挙動と同じ）。
 *
 * 【補足】`getBareMode?(): boolean` の `?` はメソッド自体が無くてもよいという意味（オプショナルメソッド）。
 * Java のインターフェースと違い、実装側がメソッドを持たなくても型に適合する。
 */
export interface CrossSessionRuntime {
  getBareMode?(): boolean;
  isSafeMode?(): boolean;
}

/** Which startup suppression turned messaging off for this session. （このセッションでメッセージングをオフにした起動時の抑止の種類） */
// 【補足】文字列リテラルのユニオン型（Java の enum に近いが、値は単なる文字列）。
export type CrossSessionMessagingSuppression = 'bare' | 'safe-mode';

/**
 * Which session-level suppression is in force, if any.
 *
 * A peer inbox is exactly the kind of surface `--safe-mode`
 * (`QWEN_CODE_SAFE_MODE`) exists to close: a socket another local process
 * can write to, plus a registry record telling every other session where
 * to find it. `--bare` (`QWEN_CODE_SIMPLE`) reaches the same verdict for a
 * different reason — it is the minimal-startup mode, and binding a socket
 * and writing a record is neither minimal nor free. Neither flag is visible
 * to the setting, so the setting alone cannot answer the question.
 *
 * The two channels are not symmetric across a process boundary, though the
 * paragraph above reads as if they were: `spawnChannel.ts` scrubs
 * `QWEN_CODE_SIMPLE` out of the environment of a `qwen --acp` child it
 * spawns (so a daemon's own bare mode does not leak into the sessions it
 * hosts), leaves `QWEN_CODE_SAFE_MODE` alone, and nothing in `packages/`
 * writes that variable. An *inherited* `QWEN_CODE_SAFE_MODE` therefore
 * suppresses messaging in every session a daemon or editor hosts, and those
 * sessions register no record at all — silently, because the explanation
 * `/peers` gives is not reachable from a driven session.
 *
 * Safe mode is reported first when both are on: it is the stronger claim
 * about what this session may touch, and naming it is the more useful
 * answer.
 *
 * 日本語
 * 有効になっているセッション単位の抑止があればそれを返す。
 *
 * peer 用の受信箱（inbox）は、まさに `--safe-mode`（`QWEN_CODE_SAFE_MODE`）が塞ぐために存在する
 * 種類の攻撃面である: 他のローカルプロセスが書き込めるソケットと、他の全セッションにその場所を
 * 教えるレジストリ記録。`--bare`（`QWEN_CODE_SIMPLE`）も別の理由で同じ結論になる — これは
 * 最小構成の起動モードであり、ソケットのバインドや記録の書き込みは最小でも無償でもない。
 * どちらのフラグも設定からは見えないので、設定だけではこの問いに答えられない。
 *
 * 上の段落は対称であるかのように読めるが、2 つの経路はプロセス境界をまたぐと非対称である:
 * `spawnChannel.ts` は自分が起動する `qwen --acp` 子プロセスの環境から `QWEN_CODE_SIMPLE` を
 * 取り除く（デーモン自身の bare モードがホストするセッションへ漏れないように）一方、
 * `QWEN_CODE_SAFE_MODE` には手を付けず、`packages/` 内でこの変数を書く箇所も無い。
 * したがって *継承された* `QWEN_CODE_SAFE_MODE` は、デーモンやエディタがホストするすべての
 * セッションでメッセージングを抑止し、それらのセッションは記録を一切登録しない — しかも黙って。
 * `/peers` が出す説明は、外部から駆動されるセッションからは見えないからである。
 *
 * 両方オンのときは safe mode を優先して報告する: このセッションが触れてよい範囲について
 * より強い主張であり、それを名指しするほうが役に立つ答えになる。
 */
export function crossSessionMessagingSuppression(
  config: CrossSessionRuntime | null | undefined,
): CrossSessionMessagingSuppression | undefined {
  if (config?.isSafeMode?.() === true) return 'safe-mode';
  if (config?.getBareMode?.() === true) return 'bare';
  return undefined;
}

/**
 * Whether this session takes part in cross-session messaging: the setting's
 * own answer, narrowed by the session-level suppressions.
 *
 * The one place this question is answered, so the interactive UI, the ACP
 * agent's hosted-session registration and `/peers` cannot drift on what
 * "on" means — including on the flags, which the setting reader cannot see
 * and which are why a session can be off with the setting on.
 *
 * 日本語
 * このセッションがセッション間メッセージングに参加するかどうか: 設定自体の答えを、
 * セッション単位の抑止で絞り込んだもの。
 *
 * この問いに答える唯一の場所。対話 UI、ACP エージェントのホストセッション登録、`/peers` が
 * 「オン」の意味でずれないようにする — 設定の読み手からは見えず、設定がオンでもセッションが
 * オフになり得る原因であるフラグについても同様。
 */
export function isCrossSessionMessagingActive(
  settings: { agents?: { crossSessionMessaging?: unknown } } | undefined,
  config: CrossSessionRuntime | null | undefined,
): boolean {
  return (
    isCrossSessionMessagingEnabled(settings) &&
    crossSessionMessagingSuppression(config) === undefined
  );
}

/** One settings file, as the scope readers below see it. （下のスコープ読み取り関数から見た、設定ファイル 1 つ分） */
interface CrossSessionScopeFile {
  settings: { agents?: { crossSessionMessaging?: unknown } };
}

/**
 * The per-scope view of settings these readers need. `LoadedSettings`
 * satisfies it; tests pass only the scopes they care about.
 *
 * 日本語
 * これらの読み取り関数が必要とする、スコープ別の設定ビュー。`LoadedSettings` はこれを満たし、
 * テストは関心のあるスコープだけを渡す。
 */
export interface CrossSessionSettingsScopes {
  merged: { agents?: { crossSessionMessaging?: unknown } };
  system?: CrossSessionScopeFile;
  systemDefaults?: CrossSessionScopeFile;
  user?: CrossSessionScopeFile;
  workspace?: CrossSessionScopeFile;
  isTrusted?: boolean;
  workspaceSettingsActive?: boolean;
}

// 【補足】そのスコープのファイルに書かれたスイッチ値（未設定なら undefined）を取り出すヘルパー。
function switchIn(file: CrossSessionScopeFile | undefined): unknown {
  return file?.settings.agents?.crossSessionMessaging;
}

// 【補足】workspace 設定を判定に含めてよいか。信頼済みフォルダ（trusted）かつ workspace 設定が
// 有効なときだけ true。未信頼のリポジトリの .qwen/settings.json で挙動を変えられないようにするため。
function workspaceCounts(settings: CrossSessionSettingsScopes): boolean {
  return (
    settings.isTrusted === true && settings.workspaceSettingsActive === true
  );
}

/**
 * Whether a person wrote `true` for the switch: in their own user
 * settings, or in this workspace's settings when those are in force.
 *
 * A different question from {@link isCrossSessionMessagingEnabled}, which an
 * unset key also answers yes. Merged settings cannot answer it: they have
 * already folded in the operator scopes, and a fleet's system-defaults file
 * that says `true` was not written by the person sitting at this session.
 * Only the scopes a user edits count.
 *
 * 日本語
 * 人がこのスイッチに明示的に `true` を書いたかどうか: 自分の user 設定、または
 * （有効な場合の）このワークスペースの設定において。
 *
 * {@link isCrossSessionMessagingEnabled} とは別の問い（あちらは未設定でも yes と答える）。
 * マージ済み設定では答えられない: すでに運用者スコープが折り込まれており、フリート全体の
 * system-defaults ファイルが `true` と書いていても、それはこのセッションの前にいる人が
 * 書いたものではないからである。ユーザーが編集するスコープだけを数える。
 *
 * 【補足】呼び出し元: packages/cli/src/ui/startInteractiveUI.tsx。inbox 失敗の原因が
 * 'unsupported_platform'（inbox の通信手段が無い OS）のときは、明示的にオプトインした人にだけ
 * 失敗を表示する判断に使われる（既定オンなので、頼んでもいない機能の失敗を全員に見せないため）。
 */
export function isCrossSessionMessagingOptedIn(
  settings: CrossSessionSettingsScopes,
): boolean {
  if (switchIn(settings.user) === true) return true;
  return workspaceCounts(settings) && switchIn(settings.workspace) === true;
}

/**
 * Which scope turned messaging off, so the remedy can name the file.
 *
 * `system-defaults` is kept apart from `system` because the remedy differs:
 * a user-scope `true` overrides a system default, but nothing overrides
 * System settings, and a workspace value may only tighten, so a user `true`
 * cannot undo a workspace `false`. Scopes are checked in the order the
 * merge lets them win, and a scope counts only when its value is the one in
 * force — the same reading `inboundPolicyScope` gives the sibling setting.
 *
 * Undefined when messaging is on, or when the value in force cannot be
 * traced to a scope (a context that carries merged settings only).
 *
 * 日本語
 * どのスコープがメッセージングをオフにしたか。対処方法の案内で該当ファイルを名指しするために使う。
 *
 * `system-defaults` を `system` と分けているのは対処法が違うため: user スコープの `true` は
 * system default を上書きできるが、System 設定は何も上書きできない。また workspace の値は
 * 厳しくする方向にしか効かないので、user の `true` で workspace の `false` は取り消せない。
 * スコープはマージで勝つ順に調べ、そのスコープの値が実際に効いている値である場合のみ数える —
 * 姉妹設定に対して `inboundPolicyScope` が行うのと同じ読み方。
 *
 * メッセージングがオンのとき、または効いている値をスコープまで辿れないとき（マージ済み設定しか
 * 持たないコンテキスト）は undefined。
 *
 * 【補足】呼び出し元: packages/cli/src/ui/commands/peers-command.ts（`/peers` でオフ理由を表示）。
 */
export type CrossSessionMessagingOffScope =
  | 'system'
  | 'system-defaults'
  | 'user'
  | 'workspace';

export function crossSessionMessagingOffScope(
  settings: CrossSessionSettingsScopes,
): CrossSessionMessagingOffScope | undefined {
  if (isCrossSessionMessagingEnabled(settings.merged)) return undefined;
  const merged = settings.merged.agents?.crossSessionMessaging;
  if (switchIn(settings.system) !== undefined) return 'system';
  if (isDeepStrictEqual(switchIn(settings.user), merged)) return 'user';
  if (isDeepStrictEqual(switchIn(settings.systemDefaults), merged)) {
    return 'system-defaults';
  }
  if (
    workspaceCounts(settings) &&
    isDeepStrictEqual(switchIn(settings.workspace), merged)
  ) {
    return 'workspace';
  }
  return undefined;
}
