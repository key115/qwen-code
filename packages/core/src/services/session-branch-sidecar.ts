/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';

// 【補足】このファイルの役割: チェックポイントから分岐（branch/fork）したセッションの
// 「分岐時点のコミット（baseCommit）」を `<sessionId>.branch.json` サイドカーに保存・読込する。
// - 書き込み: packages/cli/src/serve/routes/session.ts（セッション分岐の作成時。分岐元コミットが
//   判明していればライブ分岐でも書き、デーモン再起動後の開始コミット復元にも使われる）
// - 読み込み: packages/cli/src/serve/server/session-restore.ts（セッション復元時に再適用）
// - 移動/削除: packages/core/src/services/sessionService.ts（アーカイブ・削除・重複整理）
// 変更概要（change overview）がコミット範囲 `<baseCommit>..HEAD` を決めるために使う。

/**
 * The immutable start commit recorded when a session is branched from a
 * checkpoint (persist-only, no live entry at branch time). The change
 * overview's commit fallback scopes its window to `<baseCommit>..HEAD`; a
 * checkpoint-branch session is created by restore, not by spawn, so it cannot
 * capture the start commit in memory at creation — the branch point is
 * persisted here and re-applied when the session is restored.
 *
 * 日本語
 * チェックポイントからセッションを分岐したときに記録される、変更不可の開始コミット
 * （永続化のみで、分岐時点ではライブなエントリを持たない）。変更概要のコミット・フォールバックは
 * 範囲を `<baseCommit>..HEAD` に限定する。チェックポイント分岐セッションは spawn ではなく
 * restore によって作られるため、作成時にメモリ上で開始コミットを捕捉できない。そこで分岐点を
 * ここに永続化し、セッション復元時に再適用する。
 */
export interface SessionBranchSidecar {
  version: 1;
  baseCommit: string;
}

// 【補足】サイドカーファイル名の接尾辞（`<sessionId>.branch.json`）。
export const SESSION_BRANCH_SIDECAR_SUFFIX = '.branch.json';

// 【補足】chats ディレクトリ配下のサイドカーのパスを返す。
export function sessionBranchSidecarPath(
  chatsDir: string,
  sessionId: string,
): string {
  return path.join(chatsDir, `${sessionId}${SESSION_BRANCH_SIDECAR_SUFFIX}`);
}

// 【補足】サイドカーを読み、検証に通れば { version: 1, baseCommit } を返す。
// ファイル無し・JSON 破損・version 不一致・空の baseCommit はすべて undefined
// （＝分岐情報なしとして扱う）。例外は投げない。
export function readSessionBranchSidecar(
  filePath: string,
): SessionBranchSidecar | undefined {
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
  const baseCommit =
    typeof record['baseCommit'] === 'string' ? record['baseCommit'].trim() : '';
  if (record['version'] !== 1 || baseCommit.length === 0) return undefined;
  return { version: 1, baseCommit };
}

/**
 * Persists the branch point next to the transcript. Best-effort: a committed
 * fork must not turn into a 500 because the sidecar cannot be written, so
 * callers get a boolean instead of an exception.
 *
 * 日本語
 * 分岐点をトランスクリプトの隣に保存する。ベストエフォート: すでにコミットされたフォークが
 * サイドカーを書けないという理由で HTTP 500 にならないよう、呼び出し側には例外ではなく
 * boolean を返す。
 * 【補足】前後の空白を除去し、空文字なら書かずに false。書き込みは atomicWriteFileSync で原子的に行う。
 */
export function writeSessionBranchSidecar(
  filePath: string,
  baseCommit: string,
): boolean {
  const normalized = baseCommit.trim();
  if (normalized.length === 0) return false;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    atomicWriteFileSync(
      filePath,
      `${JSON.stringify(
        { version: 1, baseCommit: normalized } satisfies SessionBranchSidecar,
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

export function removeSessionBranchSidecar(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best-effort cleanup; the transcript is already gone.
    // ベストエフォートな後片付け。トランスクリプト本体はすでに削除済み。
  }
}

/**
 * Moves a branch sidecar across archive states. A missing source is a no-op
 * because only checkpoint-branch sessions carry one.
 *
 * 日本語
 * アーカイブ状態の間で分岐サイドカーを移動する。チェックポイント分岐セッションしか
 * サイドカーを持たないため、移動元が無ければ何もしない。
 * 【補足】別デバイス間の rename で起きる EXDEV のときだけ copy + unlink にフォールバックする。
 */
export function moveSessionBranchSidecar(from: string, to: string): void {
  if (!fs.existsSync(from)) return;
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    fs.copyFileSync(from, to);
    fs.unlinkSync(from);
  }
}
