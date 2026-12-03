/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission mode behaviour — the host's half of the mode contract.
 *
 * The five mode *names* belong to `../manager/decision/index.js`; what each
 * name means for this host belongs here: which predicate a call site should
 * ask, how loose user input is parsed, what Shift+Tab does next, and how a
 * subagent's declaration merges with its parent's mode.
 *
 * Call sites must never compare a mode against a string literal. Import a
 * predicate, or `PermissionModes` from the component.
 *
 * 日本語
 * 権限モードの振る舞い — モードに関する取り決めのうち「ホスト側」の半分。
 *
 * 5 つのモード「名前」は `../manager/decision/index.js` が持ち、その名前がこのホストで
 * 何を意味するかはここが持つ。具体的には: 呼び出し側がどの判定関数（predicate）を使うべきか、
 * ゆるい書式のユーザー入力をどうパースするか、Shift+Tab で次にどのモードへ進むか、
 * サブエージェントが宣言したモードを親のモードとどう合成するか。
 *
 * 呼び出し側はモードを文字列リテラルと直接比較してはならない。判定関数か、
 * コンポーネント側の `PermissionModes` を import して使うこと。
 */

// 【補足】このファイルの役割: 5 つの権限モード（Default / AcceptEdits / Auto / DontAsk / Yolo）
// の意味付けをまとめたユーティリティ集。
// - Default: 危険な操作のたびにユーザーへ確認する通常モード
// - AcceptEdits: ファイル編集は自動承認
// - Auto: 分類器モデル（classifier）が各ツール呼び出しの可否を判断
// - DontAsk: 確認ポップアップを一切出さない（確認が必要なものは拒否）
// - Yolo: ほぼすべて自動承認（最も危険）
// 主な利用元: packages/harness/cli/src/ui/AppContainer.tsx（Shift+Tab のモード切替）、
// packages/harness/core/src/agents/run-subagent.ts（サブエージェントのモード決定）、
// packages/harness/cli/src/ui/commands/planCommand.ts（プランモード開始可否）。

import {
  PERMISSION_MODES,
  PermissionModes,
  type PermissionMode,
} from '../manager/decision/index.js';

// ---------------------------------------------------------------------------
// Predicates
// ---------------------------------------------------------------------------
// 判定関数（predicate）群
// 【補足】文字列比較を各所に散らさず、ここに集約しておくことでモード名変更時の修正漏れを防ぐ。

/** Default mode. `undefined` counts as default: it is the absence of a choice. （Default モードか。`undefined` は「未選択」なので Default とみなす） */
export function isDefaultMode(mode: PermissionMode | undefined): boolean {
  return mode === undefined || mode === PermissionModes.Default;
}

export function isAcceptEditsMode(mode: PermissionMode | undefined): boolean {
  return mode === PermissionModes.AcceptEdits;
}

export function isAutoMode(mode: PermissionMode | undefined): boolean {
  return mode === PermissionModes.Auto;
}

export function isDontAskMode(mode: PermissionMode | undefined): boolean {
  return mode === PermissionModes.DontAsk;
}

export function isYoloMode(mode: PermissionMode | undefined): boolean {
  return mode === PermissionModes.Yolo;
}

// ---------------------------------------------------------------------------
// Parsing loose input
// ---------------------------------------------------------------------------
// ゆるい書式の入力のパース

/**
 * Extra spellings accepted from user-authored input, on top of the canonical
 * names. `bypassPermissions` is the old name for Yolo; `accepting_edits` the
 * old name for AcceptEdits.
 *
 * 日本語
 * 正式名に加えて、ユーザーが書いた入力で受け付ける別表記。`bypassPermissions` は Yolo の旧名、
 * `accepting_edits` は AcceptEdits の旧名（後方互換のため）。
 * 【補足】キーは looseKey() 済みの形（小文字・記号なし）で書かれている。
 */
const MODE_ALIASES: Readonly<Record<string, PermissionMode>> = {
  bypasspermissions: PermissionModes.Yolo,
  acceptingedits: PermissionModes.AcceptEdits,
};

/**
 * Lookup keyed by the canonical names reduced to their loose form, so that
 * `acceptEdits`, `accept-edits`, `ACCEPT_EDITS` and `accept edits` all resolve.
 * Derived from the component's list: a mode added there works here for free.
 *
 * 日本語
 * 正式名を「ゆるいキー」に正規化したものをキーにした検索表。これにより `acceptEdits`、
 * `accept-edits`、`ACCEPT_EDITS`、`accept edits` のどれでも同じモードに解決できる。
 * コンポーネント側のモード一覧から生成しているので、そちらにモードを足せばここでも自動で使える。
 * 【補足】`...` はスプレッド構文。後ろの MODE_ALIASES が同じキーを持てば上書きされる。
 * 例: 'acceptEdits' → 'acceptedits' → PermissionModes.AcceptEdits
 */
const MODE_BY_LOOSE_KEY: Readonly<Record<string, PermissionMode>> = {
  ...Object.fromEntries(PERMISSION_MODES.map((mode) => [looseKey(mode), mode])),
  ...MODE_ALIASES,
};

/** Lowercase, non-alphanumerics stripped. （小文字化し、英数字以外を取り除く） */
function looseKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Parse user-authored input — agent frontmatter, `--permission-mode`, a settings
 * file — into a mode. Returns `undefined` when the string names no mode, so the
 * caller decides between a fallback and an error.
 *
 * 日本語
 * ユーザーが書いた入力（エージェント定義の frontmatter、`--permission-mode` 引数、設定ファイル）
 * をモードに変換する。どのモードにも当たらなければ `undefined` を返し、フォールバックするか
 * エラーにするかは呼び出し側に任せる。
 * 【補足】例外を投げない設計なので、呼び出し側（例: agents/run-subagent.ts）で必ず
 * undefined の扱いを決める必要がある。
 */
export function parsePermissionMode(
  value: string | undefined,
): PermissionMode | undefined {
  if (!value) {
    return undefined;
  }
  return MODE_BY_LOOSE_KEY[looseKey(value)];
}

// ---------------------------------------------------------------------------
// Shift+Tab cycle
// ---------------------------------------------------------------------------
// Shift+Tab によるモード巡回

/**
 * The order Shift+Tab walks: strict → permissive, so the next step is
 * predictable. Deliberately its own array rather than the component's
 * `PERMISSION_MODES`, which is a vocabulary and carries no ordering promise.
 *
 * 日本語
 * Shift+Tab で巡回する順序。次に何になるか予測しやすいよう、厳しい → 緩い の順に並べる。
 * コンポーネント側の `PERMISSION_MODES` は「語彙の一覧」で順序の保証がないため、
 * あえて別の配列として定義している。
 * 【補足】実際の順序: DontAsk → Default → AcceptEdits → Yolo → Auto →（先頭に戻る）。
 * packages/harness/cli/src/ui/AppContainer.tsx のキー入力処理から getNextPermissionMode() 経由で使われる。
 */
export const PERMISSION_MODE_CYCLE: readonly PermissionMode[] = [
  PermissionModes.DontAsk,
  PermissionModes.Default,
  PermissionModes.AcceptEdits,
  PermissionModes.Yolo,
  PermissionModes.Auto,
] as const;

/** The mode after `current` in the cycle. Unknown input restarts at Default. （巡回順で `current` の次のモードを返す。未知の入力なら Default から再開） */
// 【補足】`% length` で末尾（Auto）の次は先頭（DontAsk）に戻る。
export function getNextPermissionMode(
  current: PermissionMode | undefined,
): PermissionMode {
  const index = current ? PERMISSION_MODE_CYCLE.indexOf(current) : -1;
  if (index === -1) {
    return PermissionModes.Default;
  }
  return PERMISSION_MODE_CYCLE[(index + 1) % PERMISSION_MODE_CYCLE.length];
}

// ---------------------------------------------------------------------------
// Parent / child resolution
// ---------------------------------------------------------------------------
// 親エージェント / 子エージェント間のモード解決

/**
 * Modes a child agent may not walk back. Each is a deliberate parent-level
 * decision: DontAsk is a zero-popup contract, and the other three are
 * already at least as permissive as anything a child could ask for.
 *
 * 日本語
 * 子エージェントが覆せない親のモード。どれも親が意図的に下した判断である:
 * DontAsk は「ポップアップを一切出さない」という約束であり、残りの 3 つは
 * 子が要求しうるどのモードと比べても同等以上に緩い。
 */
const PARENT_MODES_CHILDREN_CANNOT_DEMOTE: readonly PermissionMode[] = [
  PermissionModes.DontAsk,
  PermissionModes.Yolo,
  PermissionModes.AcceptEdits,
  PermissionModes.Auto,
];

/**
 * The mode a subagent actually runs under. A child may be *more* permissive
 * than a plain-default parent; it may never loosen or tighten a parent that
 * already made one of the decisions above.
 *
 * 日本語
 * サブエージェントが実際に動作するモードを決める。親がただの Default なら、子は親より
 * 「緩い」モードを選べる。親が上記のいずれかの判断を済ませている場合は、子が緩めることも
 * 厳しくすることもできない。
 * 【補足】判定表:
 *   1. 子がモード未指定 → 親のモード
 *   2. 親が DontAsk/Yolo/AcceptEdits/Auto → 親のモード（子の指定は無視）
 *   3. それ以外（親が Default）→ 子のモード
 * 呼び出し元: packages/harness/core/src/agents/run-subagent.ts
 */
export function resolveEffectiveMode(
  parentMode: PermissionMode,
  childMode: PermissionMode | undefined,
): PermissionMode {
  if (childMode === undefined) {
    return parentMode;
  }
  if (PARENT_MODES_CHILDREN_CANNOT_DEMOTE.includes(parentMode)) {
    return parentMode;
  }
  return childMode;
}

// ---------------------------------------------------------------------------
// Plan state exclusion
// ---------------------------------------------------------------------------
// プラン状態との排他制御

/**
 * Whether the active mode forbids plan state. DontAsk denies every request that
 * would prompt, so a plan session under it could never get its exit approved —
 * the two are mutually exclusive.
 *
 * Consumers: the permission checks, and the plan entry points that bypass them
 * (slash command, goal resume).
 *
 * 日本語
 * 現在のモードがプラン状態（plan mode）を禁止しているか。DontAsk は確認が必要な要求を
 * すべて拒否するため、その下でプランセッションを始めても終了の承認が決して得られない。
 * よって 2 つは相互排他である。
 *
 * 利用箇所: 権限チェック本体と、それを経由しないプラン開始経路（スラッシュコマンド、ゴール再開）。
 * 【補足】例: packages/harness/cli/src/ui/commands/planCommand.ts、goalCommand.ts、
 * packages/harness/cli/src/session/permissionMode.ts
 */
export function isPlanStateBlockedByMode(
  mode: PermissionMode | undefined,
): boolean {
  return isDontAskMode(mode);
}

/** Shown when plan entry is refused because the active mode forbids it. （現在のモードのせいでプラン開始を拒否したときに表示する文言） */
export const PLAN_MODE_BLOCKED_MESSAGE =
  'Plan mode is unavailable while the "Don\'t ask" permission mode is active. ' +
  'Switch to another permission mode to use plan mode.';

/** Shown when an active plan session is force-exited by a mode switch. （モード切替でプランセッションを強制終了したときに表示する文言） */
export const PLAN_MODE_FORCE_EXITED_MESSAGE =
  'Plan mode exited: the "Don\'t ask" permission mode is mutually exclusive ' +
  'with plan mode.';

/** Shown when Yolo is refused because settings turned it off. （設定で Yolo が無効化されていて拒否したときに表示する文言） */
export const BYPASS_PERMISSIONS_DISABLED_MESSAGE =
  'Bypass permissions mode is disabled by settings.';

/**
 * Shown when entry into auto mode is refused because no classifier model is
 * available. Auto mode hands every tool decision to that model, so without one
 * it could only fail closed on every call — refusing entry is clearer than
 * admitting the user to a mode that cannot approve anything.
 *
 * 日本語
 * 分類器モデル（classifier model）が使えないため auto モードへの切替を拒否したときに表示する文言。
 * auto モードはツール実行の判断をすべてそのモデルに委ねるので、モデルがなければ毎回
 * 安全側に倒して失敗（fail closed）するしかない。何も承認できないモードに入れるよりも、
 * 入る時点で拒否する方が分かりやすい。
 */
export const AUTO_MODE_UNSUPPORTED_MESSAGE =
  'Auto mode needs a classifier model, which is not available for this ' +
  'session. Other permission modes are unaffected.';

/**
 * What switching to a mode does to permission requests already waiting.
 *
 * One rule that two places have to agree on: the TUI acts on it, and the
 * mode-change notification reports it. The notification fires inside setPermissionMode,
 * before the queue is touched, so it can only report this by asking the same
 * question the UI will — a second copy of the predicate at the reporting site
 * would drift, and the data would then describe behaviour the code no longer has.
 *
 * - Auto, DontAsk and AcceptEdits re-run what is pending, which then answers
 *   allow or deny per item from the tool and the rules.
 * - Yolo approves what is pending outright, apart from the asks no mode can skip.
 * - Every other mode leaves the queue alone.
 *
 * 日本語
 * モードを切り替えたとき、すでに待機中の権限リクエスト（確認待ちキュー）がどうなるか。
 *
 * これは 2 か所で一致していなければならない 1 つのルール: TUI はこれに従って実際に処理し、
 * モード変更通知はこれを報告する。通知は setPermissionMode の中でキューに触れる前に発火するので、
 * UI と同じ問いをこの関数に投げることでしか正しく報告できない。報告側に判定を複製すると
 * いずれずれてしまい、通知データがコードの実際の動作と食い違うことになる。
 *
 * - Auto / DontAsk / AcceptEdits: 待機中のものを再評価し、ツールとルールに従って項目ごとに許可/拒否を出す。
 * - Yolo: どのモードでもスキップできない確認を除き、待機中のものをそのまま承認する。
 * - その他のモード: キューには手を付けない。
 * 【補足】戻り値の producedRecheck は「再チェックを起こした」、resolvedPrompt は
 * 「確認プロンプトを解決（承認）した」を表すフラグ。
 */
export function permissionModeQueueEffect(mode: PermissionMode | undefined): {
  producedRecheck: boolean;
  resolvedPrompt: boolean;
} {
  if (isAutoMode(mode) || isDontAskMode(mode) || isAcceptEditsMode(mode)) {
    return { producedRecheck: true, resolvedPrompt: false };
  }
  if (isYoloMode(mode)) {
    return { producedRecheck: false, resolvedPrompt: true };
  }
  return { producedRecheck: false, resolvedPrompt: false };
}
