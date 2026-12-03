/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

/**
 * OSC 7501 Program Status Protocol encoder.
 *
 * Wire format: ESC ] 7501 ; key=value(:key=value)* ST
 * Free text (title, msg) is base64(UTF-8) so `:` and `;` never break pairs.
 * Always terminated with ST (ESC \) — the clear sequences included — so every
 * report uses the same terminator regardless of terminal.
 */
// OSC 7501 のプログラム状態プロトコルのエンコーダー。
// キーと値の組をコロンで区切る。
// title と msg の自由記述は UTF-8 を Base64 化し、コロンやセミコロンで組が崩れないようにする。
// 消去シーケンスも含め、すべての報告を共通の ST で終端する。
//
// 【補足】このファイルの役割: OSC 7501（端末に「このプログラムは作業中/入力待ち/完了」などの状態を知らせる独自プロトコル）の
// 送信シーケンスを組み立てる純粋関数群。端末側はタブのバッジや通知などに使う【推測】。
// 主な利用箇所:
// - packages/harness/cli/src/ui/utils/programStatus.ts（セッション状態から ProgramStatus を作り formatProgramStatus() で文字列化）
// - packages/harness/cli/src/ui/hooks/useProgramStatus.ts（差分だけを stdout に書く、終了時に CLEAR_PROGRAM_STATUS）
// - packages/harness/cli/src/ink/terminal-querier.ts（PROGRAM_STATUS_QUERY で端末の対応を確認）
// 【補足】出力例: formatProgramStatus({ state: 'working', progress: 40 })
//   → ESC ] 7501 ; state=working:progress=40:app=<CLI 名> ESC \ （末尾が ST）

import { BRAND_CLI_BIN } from '@qwen-code/core';
import { OSC, OSC_PREFIX, ST } from './osc.js';

// 【補足】ProgramState: idle=待機、working=処理中、blocked=利用者の操作待ち、done=完了、error=失敗。
// BlockedKind: blocked の理由（permission=ツール実行の許可待ち、question=質問への回答待ち、auth=認証待ち）。
export type ProgramState = 'idle' | 'working' | 'blocked' | 'done' | 'error';
export type BlockedKind = 'permission' | 'question' | 'auth';

// 【補足】1 件のレコード。id が無いものがルート（メインセッション）、id 付きはバックグラウンドのエージェントや
// ワークフロー等の子レコード（ui/utils/programStatus.ts の toSubagentProgramStatuses() が生成）。
export interface ProgramStatus {
  state: ProgramState;
  /** Child record id. Omitted for the root record. */
  // 子レコードの ID。
  // ルートレコードでは省略する。
  id?: string;
  /** Only sent with `blocked`. */
  // blocked の場合にだけ送る。
  kind?: BlockedKind;
  /** 0..100, only sent with `working` / `blocked`. */
  // 0～100 の値。
  // working または blocked の場合にだけ送る。
  progress?: number;
  title?: string;
  msg?: string;
}

// 【補足】app= に入れるプログラム名。製品ごとのブランド設定（@qwen-code/core の BRAND_CLI_BIN）から取る。
export const PROGRAM_STATUS_APP = BRAND_CLI_BIN;

/** Decoded byte limits from the spec (encoded: 256 / 2732). */
// 仕様で定めたデコード後のバイト数の制限。
// エンコード後は 256 と 2732。
export const PROGRAM_STATUS_TITLE_MAX_BYTES = 192;
export const PROGRAM_STATUS_MSG_MAX_BYTES = 2048;
const ID_MAX_LENGTH = 32;

// 【補足】本体を ESC ] 7501 ; と ST（ESC \）で囲む内部ヘルパー。
function sequence(body: string): string {
  return `${OSC_PREFIX}${OSC.PROGRAM_STATUS};${body}${ST}`;
}

/** Feature probe. A supporting terminal replies `OSC 7501 ; ? ... ST`. */
// 端末の対応状況を調べる問い合わせ。
// 対応端末は OSC 7501 の疑問符付きの応答を返す。
export const PROGRAM_STATUS_QUERY = sequence('?');

/** Remove every record this program reported. */
// このプログラムが報告したレコードをすべて取り除く。
export const CLEAR_PROGRAM_STATUS = sequence('state=clear');

/**
 * Normalizes an id segment to `[A-Za-z0-9_.+-]{1,32}`. Returns undefined when
 * nothing usable is left.
 */
// ID の一区間を、英数字、アンダースコア、ピリオド、プラス、ハイフンの 1～32 文字に正規化する。
// 使用できる文字が残らなければ undefined。
export function sanitizeProgramStatusId(id: string): string | undefined {
  // 【補足】許可されない文字はハイフンに置換して 32 文字に切り詰め、英数字が 1 文字も無ければ使えない ID とみなす。
  const cleaned = id.replace(/[^A-Za-z0-9_.+-]/g, '-').slice(0, ID_MAX_LENGTH);
  return /[A-Za-z0-9]/.test(cleaned) ? cleaned : undefined;
}

/** Remove one child record (and its descendants). */
// 子レコード一つと、その配下のレコードを取り除く。
export function clearProgramStatusRecord(id: string): string {
  return sequence(`state=clear:id=${id}`);
}

/** Cuts `text` to at most `maxBytes` of UTF-8 without splitting a code point. */
// text を UTF-8 で maxBytes バイト以内に切り詰める。
// コードポイントは途中で分割しない。
export function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  // Step back over continuation bytes (10xxxxxx) to a code point boundary.
  // 継続バイト（10xxxxxx）を後方にたどり、コードポイントの境界まで戻る。
  // 【補足】UTF-8 では多バイト文字の 2 バイト目以降が必ず 10xxxxxx になる。bytes[end] が継続バイトなら
  // その位置は文字の途中なので、先頭バイトの位置まで戻ってから切ることで文字化けを防ぐ。
  // `!` は非 null アサーション（配列要素が undefined でないことをコンパイラーに伝える）。
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

/**
 * Prepares free text for the wire: control characters (C0, DEL, C1) become
 * spaces, whitespace collapses to one line, then it is cut to `maxBytes`.
 * Returns undefined for text that ends up empty.
 */
// 自由記述を送信用に整える。
// C0、DEL、C1 の制御文字は空白に置き換え、空白類をまとめて 1 行にし、maxBytes で切り詰める。
// 結果が空なら undefined を返す。
export function encodeProgramStatusText(
  text: string,
  maxBytes: number,
): string | undefined {
  // 【補足】ESLint の no-control-regex（正規表現中の制御文字を禁止するルール）を、意図的に制御文字を除去するこの行でだけ無効化している。
  const oneLine = text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!oneLine) return undefined;
  return Buffer.from(truncateUtf8(oneLine, maxBytes), 'utf8').toString(
    'base64',
  );
}

/** Encodes a full report. Every report replaces its record entirely. */
// 完全な報告をエンコードする。
// 各報告は対象のレコード全体を置き換える。
// 【補足】組み立て規則:
// 1. state は必須、id は子レコードの場合のみ。
// 2. kind は blocked のときだけ、progress は working/blocked のときだけ（0〜100 に丸めて範囲を制限）。
// 3. app は常に付ける。title/msg は Base64 化し、空になったら省略する。
// 4. 各組を ':' で連結し、OSC 7501 のシーケンスで包む。
export function formatProgramStatus(status: ProgramStatus): string {
  const pairs = [`state=${status.state}`];
  if (status.id !== undefined) pairs.push(`id=${status.id}`);
  if (status.state === 'blocked' && status.kind) {
    pairs.push(`kind=${status.kind}`);
  }
  if (
    (status.state === 'working' || status.state === 'blocked') &&
    status.progress !== undefined &&
    Number.isFinite(status.progress)
  ) {
    const progress = Math.min(100, Math.max(0, Math.round(status.progress)));
    pairs.push(`progress=${progress}`);
  }
  pairs.push(`app=${PROGRAM_STATUS_APP}`);
  const title =
    status.title !== undefined
      ? encodeProgramStatusText(status.title, PROGRAM_STATUS_TITLE_MAX_BYTES)
      : undefined;
  if (title) pairs.push(`title=${title}`);
  const msg =
    status.msg !== undefined
      ? encodeProgramStatusText(status.msg, PROGRAM_STATUS_MSG_MAX_BYTES)
      : undefined;
  if (msg) pairs.push(`msg=${msg}`);
  return sequence(pairs.join(':'));
}
