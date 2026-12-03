/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Helpers shared by every BackendAdaptor: wire-shape munging that both the
 * qwen serve adaptor and the ACP adaptor need — permission-option
 * classification, tool-call title text, and clamped summaries. Extracted
 * from qwen-code-adaptor.ts verbatim; keep both adaptors importing from
 * here rather than re-deriving the rules.
 *
 * 日本語
 * すべての BackendAdaptor で共有するヘルパー群。qwen serve アダプターと ACP アダプターの双方が必要とする
 * ワイヤ形式（通信データの形）の加工処理、つまり権限選択肢の分類、ツール呼び出しのタイトル文字列、
 * 長さを制限した要約を提供する。qwen-code-adaptor.ts からそのまま抽出したもので、
 * 両アダプターとも規則を独自に作り直さず、ここから import し続けること。
 * 【補足】このファイルの役割: 上記のとおり。主な利用元は acp-adaptor.ts。
 * 【注意: 実装との差異】現状 qwen-code-adaptor.ts はこのファイルを import しておらず、isRecord /
 * classifyOption / pickLeastEscalating / describeToolCall / stripControlSequences / tailSlice / clampTail /
 * sanitizeTitleLine と MAX_* 定数の独自コピーを持っている。さらに qwen-code-adaptor.ts 側の classifyOption には
 * 単語ヒューリスティックが残っており、ここの版（常に 'other'）とは挙動が異なるため「そのまま抽出」でもない。
 */

import type { PermissionOption } from './types.js';

// 【補足】PermissionOption['kind'] はインデックスアクセス型（indexed access type）で、
// types.ts の PermissionOption.kind の型（'proceed' | 'reject' | 'other'）をそのまま取り出す。
export type PermissionOptionKind = PermissionOption['kind'];

// 【補足】ターン完了時の要約（summary）と詳細（detail）の最大文字数。4_000 の _ は数値区切り（読みやすさのためだけ）。
export const MAX_SUMMARY_CHARS = 4_000;
export const MAX_DETAIL_CHARS = 48_000;

// 【補足】配列でも null でもない「普通のオブジェクト」かを判定する型ガード（type guard）。
// 戻り値の型 `value is Record<string, unknown>` により、true の分岐では value がオブジェクトとして扱える。
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Map one wire permission option to the adaptor's kind + escalation.
 *
 * Both qwen serve and ACP stamp every option with the structured `kind`
 * (`allow_once` | `allow_always` | `reject_once` | `reject_always` — see
 * `toPermissionOptions` in packages/cli acp-integration/permissionUtils.ts);
 * that is authoritative when present. An unknown structured kind fails
 * closed to 'other'. The word heuristics run only when the backend omitted
 * the field entirely.
 *
 * 日本語
 * ワイヤ上の権限選択肢 1 つを、アダプターの kind と escalation（許可の範囲）に対応付ける。
 *
 * qwen serve も ACP も、すべての選択肢に構造化された `kind`
 * （`allow_once` | `allow_always` | `reject_once` | `reject_always`。packages/cli の
 * acp-integration/permissionUtils.ts にある `toPermissionOptions` を参照）を付与しており、
 * それが存在する場合は正とする。未知の構造化 kind は安全側に倒して（fail closed）'other' とする。
 * 単語によるヒューリスティックは、バックエンドがこのフィールドを完全に省略した場合にのみ実行される。
 * 【注意: 実装との差異】現在の実装では、kind が省略された場合も単語ヒューリスティックは実行されず、
 * 常に 'other' を返す（下のコメント参照）。引数 optionId / name は現状使われていない。
 */
export function classifyOption(
  optionId: string,
  name: string | undefined,
  wireKind: string | undefined,
): { kind: PermissionOptionKind; escalation?: 'once' | 'always' } {
  switch (wireKind) {
    case 'allow_once':
      return { kind: 'proceed', escalation: 'once' };
    case 'allow_always':
      return { kind: 'proceed', escalation: 'always' };
    case 'reject_once':
      return { kind: 'reject', escalation: 'once' };
    case 'reject_always':
      return { kind: 'reject', escalation: 'always' };
    default:
      break;
  }
  // Fail closed: a structured kind we do not understand must not be votable
  // through a bare "allow"/"deny".
  // 安全側に倒す: 理解できない構造化 kind は、単なる「許可」「拒否」の音声で投票できてはならない。
  if (wireKind !== undefined) return { kind: 'other' };
  // No structured kind at all: this is a generic/non-qwen agent (the
  // target of this PR). Word heuristics over free-form labels can be
  // inverted by negation ("Do not allow" → proceed), so fail closed
  // rather than guess — the spoken ask surfaces the title for the user
  // to decide.
  // 構造化 kind が全く無い場合: これは汎用の（qwen 以外の）エージェント（この PR の対象）である。
  // 自由記述のラベルに対する単語ヒューリスティックは否定表現で反転しうる（"Do not allow" → proceed）ため、
  // 推測せず安全側に倒す。音声での問いかけでタイトルを提示し、ユーザーに判断させる。
  return { kind: 'other' };
}

/**
 * The narrowest option of the wanted kind. A bare voice "allow" must take
 * the one-shot grant, never persist an always-allow rule (serve offers
 * [proceed_always_project, proceed_always_user, proceed_once, cancel] —
 * first-match would pick the project-wide rule).
 *
 * 日本語
 * 指定した kind の中で最も範囲の狭い選択肢を返す。音声で単に「許可」と言われたら 1 回限りの許可を選び、
 * 常時許可ルールを永続化してはならない（serve は [proceed_always_project, proceed_always_user,
 * proceed_once, cancel] を提示するので、最初に一致したものを選ぶとプロジェクト全体のルールを選んでしまう）。
 * 【補足】順位は once=0、不明（undefined）=1、always=2 で、最小のものを選ぶ。該当がなければ undefined。
 */
export function pickLeastEscalating(
  options: readonly PermissionOption[],
  wanted: PermissionOptionKind,
): PermissionOption | undefined {
  const rank = (option: PermissionOption): number =>
    option.escalation === 'once' ? 0 : option.escalation === undefined ? 1 : 2;
  let best: PermissionOption | undefined;
  for (const candidate of options) {
    if (candidate.kind !== wanted) continue;
    if (best === undefined || rank(candidate) < rank(best)) best = candidate;
  }
  return best;
}

/**
 * Compose the human-readable permission title. Control sequences are
 * stripped (the title flows verbatim into the spoken ask and keys the
 * broker's standing rule — raw ESC/OSC bytes must not reach speech or
 * anchor a trust grant), but NOT truncated to the first line: the
 * standing-rule key must span the whole command.
 *
 * 日本語
 * 人間が読める権限要求のタイトルを組み立てる。制御シーケンスは除去する（タイトルは音声の問いかけに
 * そのまま流れ、ブローカーの常設ルールのキーにもなる。生の ESC/OSC バイトが音声に届いたり、
 * 信頼付与の根拠になったりしてはならない）。ただし先頭行への切り詰めは「しない」。
 * 常設ルールのキーはコマンド全体を含まなければならないからだ。
 * 【補足】形式は "name: command（無ければ title）"。どちらも無ければ 'a tool call'。
 */
export function describeToolCall(toolCall: unknown): string {
  if (!isRecord(toolCall)) return 'a tool call';
  const name = typeof toolCall['name'] === 'string' ? toolCall['name'] : '';
  const command =
    typeof toolCall['command'] === 'string' ? toolCall['command'] : '';
  const title = typeof toolCall['title'] === 'string' ? toolCall['title'] : '';
  const detail = stripControlSequences(command || title);
  if (name && detail) return `${name}: ${detail}`;
  return name || detail || 'a tool call';
}

/**
 * Remove terminal control sequences without the first-line cut that
 * sanitizeTitleLine applies — the permission key needs the whole command.
 * Mirrors the same sequence families (OSC, CSI, SS2/SS3/DCS, C0/DEL/C1).
 *
 * 日本語
 * 端末制御シーケンスを除去する。sanitizeTitleLine と違い先頭行への切り詰めは行わない
 * （権限のキーにはコマンド全体が必要なため）。対象とするシーケンスの種類は同じ
 * （OSC、CSI、SS2/SS3/DCS、C0/DEL/C1）。
 * 【補足】OSC/CSI 等は削除し、残った制御文字は空白に置き換える。ただしタブ（\x09）・改行（\x0a）・CR（\x0d）は残す。
 */
export function stripControlSequences(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b[NOP]/g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, ' ')
  );
}

/**
 * Slice the last `max` UTF-16 units, snapping the cut off a split surrogate
 * pair: a cut landing between the halves would lead with a lone low
 * surrogate that renders/speaks as U+FFFD.
 *
 * 日本語
 * 末尾から `max` 個の UTF-16 コード単位を切り出す。サロゲートペアの途中で切れる場合は位置をずらす。
 * ペアの間で切れると、先頭が単独の下位サロゲートになり、U+FFFD（置換文字）として表示・読み上げされるため。
 * 【補足】JavaScript の文字列は UTF-16 なので、絵文字などは 2 単位（サロゲートペア）で表現される。
 */
export function tailSlice(text: string, max: number): string {
  let start = text.length - max;
  const unit = text.charCodeAt(start);
  if (unit >= 0xdc00 && unit <= 0xdfff) start += 1;
  return text.slice(start);
}

// 【補足】前後の空白を除いた上で max を超えたら末尾側を残し、先頭に「…」を付ける。
// ターンの結果は最後の方が重要（結論が末尾にある）ため、先頭ではなく末尾を残している【推測】。
export function clampTail(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `…${tailSlice(trimmed, max)}`;
}

/**
 * One clean line for a tool-call title: first line only, terminal control
 * sequences stripped. Minimal inline of core's stripTerminalControlSequences
 * (packages/core utils/terminalSafe.ts) — the monolith's voice consumer
 * applied the same guard before titles reached the realtime model
 * (live-session-coordinator.ts), and neither acp-bridge nor the daemon
 * sanitizes upstream.
 *
 * 日本語
 * ツール呼び出しのタイトルを 1 行のきれいな文字列にする。先頭行のみを使い、端末制御シーケンスを除去する。
 * core の stripTerminalControlSequences（packages/core の utils/terminalSafe.ts）を最小限インライン化したもの。
 * 一体型（monolith）時代の音声側の利用者も、タイトルがリアルタイムモデルに届く前に同じガードを
 * 適用していた（live-session-coordinator.ts）。acp-bridge もデーモンも上流ではサニタイズしない。
 */
export function sanitizeTitleLine(title: string): string {
  const firstLine = title.split(/\r?\n/, 1)[0] ?? '';
  return (
    firstLine
      // OSC: ESC ] ... (BEL | ST)
      // （OSC: オペレーティングシステムコマンド。ESC ] で始まり BEL か ST で終わる）
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
      // CSI: ESC [ params intermediates final
      // （CSI: 制御シーケンス導入子。ESC [ に続くパラメータ・中間バイト・終端バイト。色指定などに使われる）
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
      // SS2/SS3/DCS leaders
      // （SS2/SS3/DCS の先頭部分）
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b[NOP]/g, '')
      // Remaining C0 controls + DEL + C1 controls
      // （残りの C0 制御文字 + DEL + C1 制御文字を空白に置換）
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
      .trim()
  );
}
