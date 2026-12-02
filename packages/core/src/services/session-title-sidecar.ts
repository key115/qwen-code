/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';

// 【補足】このファイルの役割: セッションの表示名（タイトル）を、トランスクリプト
// `<chatsDir>/<sessionId>.jsonl` の隣に置く小さな JSON「サイドカー」ファイル
// `<sessionId>.title.json` として読み書き・削除・移動する。
// トランスクリプト全体を読まずにセッション一覧でタイトルを表示できるようにするためのもの。
// 主な呼び出し元:
// - packages/core/src/services/chatRecordingService.ts（タイトル確定時・初回プロンプト時に書き込み）
// - packages/core/src/services/sessionService.ts（一覧表示での読み取り、削除・アーカイブ時の削除/移動、
//   セッション複製時のコピー）
// すべて同期 API（fs.*Sync）で、失敗しても例外を投げない「ベストエフォート」設計が基本
// （moveSessionTitleSidecar だけは EXDEV 以外の失敗を呼び出し元に投げる）。

/**
 * Where a persisted display name came from. `prompt` is derived from the
 * session's first user prompt and only exists so a transcript that loses its
 * head keeps a label; it is not a custom title.
 *
 * 日本語
 * 保存された表示名の出どころ。`prompt` はセッション最初のユーザープロンプトから
 * 生成したもので、トランスクリプトの先頭が失われても（切り詰め等）ラベルを保てるように
 * するためだけに存在する。ユーザーが付けたカスタムタイトルではない。
 * 【補足】`manual` はユーザーが明示的に付けた名前、`auto` は LLM 等で自動生成された名前（【推測】）。
 * 文字列リテラルのユニオン型は Java の enum に近いが、実体は単なる文字列。
 */
export type SessionTitleSidecarSource = 'manual' | 'auto' | 'prompt';

// 【補足】サイドカー JSON の形。`version: 1` はリテラル型で、値 1 以外を型レベルで拒否する。
// updatedAt は ISO 8601 文字列。
export interface SessionTitleSidecar {
  version: 1;
  displayName: string;
  source: SessionTitleSidecarSource;
  updatedAt: string;
}

export const SESSION_TITLE_SIDECAR_SUFFIX = '.title.json';

/** Matches the cap `PATCH /session/:id/metadata` applies to display names. （`PATCH /session/:id/metadata` が表示名に課す上限と一致させている。） */
const MAX_DISPLAY_NAME_CHARS = 256;

/**
 * The list reader's prompt policy: at most 200 code points, then an ellipsis.
 * Shared by every writer so the sidecar never stores a string the list would
 * have rendered differently (UTF-16 `slice` could also split a surrogate pair).
 *
 * 日本語
 * 一覧表示側のプロンプト切り詰め方針: 最大 200 コードポイント、超えたら省略記号（...）を付ける。
 * すべての書き込み側でこれを共有し、一覧が描画するものと異なる文字列をサイドカーに保存しない
 * ようにしている（UTF-16 単位の `slice` ではサロゲートペアを分断する恐れもある）。
 * 【補足】`for (const codePoint of text)` は文字列をコードポイント単位で列挙する
 * （Java の String#codePoints() 相当）。絵文字などの 2 ユニット文字も 1 個として数える。
 * 呼び出し元: sessionService.ts（一覧用タイトル生成）、chatRecordingService.ts
 * （最初のプロンプトから 'prompt' ソースのサイドカーを作るとき）。
 */
export function truncateTitleForList(
  text: string,
  maxCodePoints = 200,
): string {
  const codePoints: string[] = [];
  for (const codePoint of text) {
    if (codePoints.length === maxCodePoints) {
      return `${codePoints.join('')}...`;
    }
    codePoints.push(codePoint);
  }
  return text;
}

/** Hard cap without an ellipsis, counted in code points so no pair splits. （省略記号なしの強制上限。コードポイント単位で数えるのでサロゲートペアは分断されない。） */
function truncateCodePoints(text: string, maxCodePoints: number): string {
  const codePoints = Array.from(text);
  return codePoints.length <= maxCodePoints
    ? text
    : codePoints.slice(0, maxCodePoints).join('');
}

// 【補足】トランスクリプトと同じ chats ディレクトリ内のサイドカーパスを組み立てる。
export function sessionTitleSidecarPath(
  chatsDir: string,
  sessionId: string,
): string {
  return path.join(chatsDir, `${sessionId}${SESSION_TITLE_SIDECAR_SUFFIX}`);
}

// 【補足】サイドカーを読み、検証して返す。ファイルが無い・壊れている・version 違い・
// 名前が空/長すぎ・source が未知の場合はすべて undefined（＝サイドカーなし扱い）。
// 外部から書き換えられうるファイルなので、unknown として受けて 1 項目ずつ型を確認している。
export function readSessionTitleSidecar(
  filePath: string,
): SessionTitleSidecar | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  const displayName =
    typeof record['displayName'] === 'string'
      ? record['displayName'].trim()
      : '';
  const source = record['source'];
  if (
    record['version'] !== 1 ||
    displayName.length === 0 ||
    Array.from(displayName).length > MAX_DISPLAY_NAME_CHARS ||
    (source !== 'manual' && source !== 'auto' && source !== 'prompt')
  ) {
    return undefined;
  }
  const updatedAt =
    typeof record['updatedAt'] === 'string' ? record['updatedAt'] : '';
  return {
    version: 1,
    displayName,
    source,
    updatedAt,
  };
}

/**
 * Persists the session's current display name next to the transcript.
 * Best-effort: a session must keep working when the sidecar cannot be
 * written, so callers get a boolean instead of an exception.
 *
 * 日本語
 * セッションの現在の表示名をトランスクリプトの隣に永続化する。
 * ベストエフォート: サイドカーを書けなくてもセッションは動き続けなければならないので、
 * 呼び出し元には例外ではなく boolean を返す。
 * 【補足】処理の流れ: 前後空白を除去 → 256 コードポイントに切り詰め → 空なら false →
 * ディレクトリ作成 → 一時ファイル経由のアトミック書き込み（途中で落ちても半端なファイルを
 * 残さない）で権限 0600（所有者のみ読み書き）として保存。`satisfies` は値が型に適合するかを
 * コンパイル時に検査するだけで、値の型自体は変えない TypeScript の構文。
 */
export function writeSessionTitleSidecar(
  filePath: string,
  displayName: string,
  source: SessionTitleSidecarSource,
): boolean {
  const normalized = truncateCodePoints(
    displayName.trim(),
    MAX_DISPLAY_NAME_CHARS,
  );
  if (normalized.length === 0) return false;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    atomicWriteFileSync(
      filePath,
      `${JSON.stringify(
        {
          version: 1,
          displayName: normalized,
          source,
          updatedAt: new Date().toISOString(),
        } satisfies SessionTitleSidecar,
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    return true;
  } catch {
    return false;
  }
}

// 【補足】セッション削除時などにサイドカーを消す。force: true なので存在しなくてもエラーにならない。
export function removeSessionTitleSidecar(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best-effort cleanup; the transcript is already gone.
    // ベストエフォートの後始末。トランスクリプト自体はすでに消えている。
  }
}

/**
 * Moves a title sidecar across archive states. A missing source is a no-op
 * because most sessions never get an explicit title.
 *
 * 日本語
 * アーカイブ状態の切り替え（アーカイブ/復元）に合わせてタイトルサイドカーを移動する。
 * 移動元が無ければ何もしない。ほとんどのセッションは明示的なタイトルを持たないため。
 * 【補足】renameSync は別ファイルシステム間では EXDEV で失敗するので、その場合だけ
 * コピー＋削除で代替する。それ以外のエラーは呼び出し元（sessionService.ts）へ投げる。
 */
export function moveSessionTitleSidecar(from: string, to: string): void {
  if (!fs.existsSync(from)) return;
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    fs.copyFileSync(from, to);
    fs.unlinkSync(from);
  }
}
