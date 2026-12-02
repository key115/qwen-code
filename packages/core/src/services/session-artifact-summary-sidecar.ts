/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';
import { isNodeError } from '../utils/errors.js';
import { MAX_PERSISTED_ARTIFACTS } from './session-artifact-persistence.js';

// 【補足】このファイルの役割: セッションの「復元可能なアーティファクト（artifact）数」を、
// トランスクリプト（<sessionId>.jsonl）の隣に `<sessionId>.artifacts.json` という
// サイドカー（sidecar）ファイルとして読み書きする小さなユーティリティ群。
// - 書き込み: packages/core/src/services/chatRecordingService.ts と sessionService.ts から
//   writeSessionArtifactSummarySidecar() が呼ばれる。
// - 読み込み: packages/cli/src/serve/server/session-list.ts のセッション一覧生成で
//   readSessionArtifactSummarySidecarAsync() が使われる。
// - 移動/削除: sessionService.ts のアーカイブ・削除処理から move/remove が呼ばれる。
// 正本（source of truth）はジャーナルであり、このファイルは一覧表示を速くするための派生キャッシュ。

/**
 * Derived cache of the session's restorable artifact count, written next to
 * the transcript so the session list can surface it without reading the
 * journal. The journal is authoritative; a missing or stale sidecar only
 * costs the list a count, never correctness.
 *
 * 日本語
 * セッションの復元可能なアーティファクト数の派生キャッシュ。トランスクリプトの隣に書かれ、
 * セッション一覧がジャーナルを読まずに件数を表示できるようにする。ジャーナルが正本であり、
 * サイドカーが欠けていたり古かったりしても、一覧の件数表示が失われるだけで正しさは損なわれない。
 * 【補足】`version: 1` はリテラル型（literal type）で、値 1 以外を型レベルで拒否する。
 * Java の enum 定数に近い使い方で、将来のフォーマット変更時の判別に使う。
 */
export interface SessionArtifactSummarySidecar {
  version: 1;
  artifactCount: number;
  updatedAt: string;
}

// 【補足】サイドカーファイル名の接尾辞。`<sessionId>.artifacts.json` になる。
export const SESSION_ARTIFACT_SUMMARY_SIDECAR_SUFFIX = '.artifacts.json';

// 【補足】chats ディレクトリとセッション ID からサイドカーの絶対パスを組み立てる。
export function sessionArtifactSummarySidecarPath(
  chatsDir: string,
  sessionId: string,
): string {
  return path.join(
    chatsDir,
    `${sessionId}${SESSION_ARTIFACT_SUMMARY_SIDECAR_SUFFIX}`,
  );
}

// 【補足】JSON 文字列を検証付きでパースする。壊れた JSON、version 不一致、
// 件数が安全な整数でない／負数／上限 MAX_PERSISTED_ARTIFACTS 超過の場合は undefined を返す
// （例外は投げない）。外部ファイルは改ざん・破損され得るため、型を `unknown` で受けて
// 1 フィールドずつ型ガード（typeof チェック）で絞り込んでいる。
function parseSessionArtifactSummarySidecar(
  raw: string,
): SessionArtifactSummarySidecar | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  const artifactCount = record['artifactCount'];
  if (
    record['version'] !== 1 ||
    typeof artifactCount !== 'number' ||
    !Number.isSafeInteger(artifactCount) ||
    artifactCount < 0 ||
    artifactCount > MAX_PERSISTED_ARTIFACTS
  ) {
    return undefined;
  }
  const updatedAt =
    typeof record['updatedAt'] === 'string' ? record['updatedAt'] : '';
  return {
    version: 1,
    artifactCount,
    updatedAt,
  };
}

// 【補足】同期版の読み込み。ファイルが無い・読めない場合は undefined
// （sessionService.ts の件数補正処理から呼ばれる）。
export function readSessionArtifactSummarySidecar(
  filePath: string,
): SessionArtifactSummarySidecar | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
  return parseSessionArtifactSummarySidecar(raw);
}

/**
 * Async variant for the session-list enrichment loop: awaiting it per
 * session yields the event loop between reads, so a mid-scan abort is
 * observable and concurrent requests are not stalled behind a large scan.
 * A missing file reads as undefined; unexpected I/O errors throw (the
 * caller's best-effort catch handles them), mirroring readSessionPrsDetailed.
 *
 * 日本語
 * セッション一覧の情報付加ループ向けの非同期版。セッションごとに await することで
 * 読み込みの合間にイベントループへ制御を返すため、スキャン途中の中断（abort）を検知でき、
 * 大きなスキャンの後ろで他のリクエストが待たされることもない。
 * ファイルが無ければ undefined、想定外の I/O エラーは throw する（呼び出し側の
 * ベストエフォートな catch が処理する）。readSessionPrsDetailed と同じ方針。
 * 【補足】中断シグナル（AbortSignal）が渡された場合は readFile にも渡し、読み込み中でも
 * キャンセルできるようにしている。catch 内でも throwIfAborted() を先に呼ぶのは、
 * 失敗時点ですでに中断されていれば、エラー種別（ENOENT を含む）に関係なく signal の中断理由を
 * 呼び出し側に投げ、undefined を返して処理を続けさせないため【推測】。
 */
export async function readSessionArtifactSummarySidecarAsync(
  filePath: string,
  options: { signal?: AbortSignal } = {},
): Promise<SessionArtifactSummarySidecar | undefined> {
  let raw: string;
  try {
    options.signal?.throwIfAborted();
    raw = options.signal
      ? await fsPromises.readFile(filePath, {
          encoding: 'utf8',
          signal: options.signal,
        })
      : await fsPromises.readFile(filePath, 'utf8');
  } catch (error) {
    options.signal?.throwIfAborted();
    if (isNodeError(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
  return parseSessionArtifactSummarySidecar(raw);
}

/**
 * Persists the session's restorable artifact count next to the transcript.
 * Best-effort: a session must keep working when the sidecar cannot be
 * written, so callers get a boolean instead of an exception.
 *
 * 日本語
 * セッションの復元可能なアーティファクト数をトランスクリプトの隣に保存する。
 * ベストエフォート: サイドカーが書けなくてもセッションは動き続けなければならないため、
 * 呼び出し側には例外ではなく boolean（成功/失敗）を返す。
 * 【補足】atomicWriteFileSync（一時ファイルに書いてから rename）で書くので、途中で落ちても
 * 中途半端な JSON が残らない。mode 0o600 は所有者のみ読み書き可のパーミッション。
 * `satisfies` は「この値が型に適合するか」をコンパイル時に検査しつつ、値の型自体は
 * 広げない TypeScript の演算子（Java には相当機能がない）。
 */
export function writeSessionArtifactSummarySidecar(
  filePath: string,
  artifactCount: number,
): boolean {
  if (
    !Number.isSafeInteger(artifactCount) ||
    artifactCount < 0 ||
    artifactCount > MAX_PERSISTED_ARTIFACTS
  ) {
    return false;
  }
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    atomicWriteFileSync(
      filePath,
      `${JSON.stringify(
        {
          version: 1,
          artifactCount,
          updatedAt: new Date().toISOString(),
        } satisfies SessionArtifactSummarySidecar,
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

export function removeSessionArtifactSummarySidecar(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best-effort cleanup; the transcript is already gone.
    // ベストエフォートな後片付け。トランスクリプト本体はすでに削除済み。
  }
}

/**
 * Moves an artifact summary sidecar across archive states. A missing source
 * is a no-op because most sessions never get a sidecar.
 *
 * 日本語
 * アーカイブ状態（通常/アーカイブ済み）の間でサイドカーを移動する。ほとんどのセッションは
 * サイドカーを持たないので、移動元が無ければ何もしない。
 * 【補足】renameSync はファイルシステム（デバイス）をまたぐと EXDEV エラーになるため、
 * その場合だけ「コピーしてから元を削除」にフォールバックする。それ以外のエラーは再 throw し、
 * sessionService.ts 側で警告ログに変換される。
 */
export function moveSessionArtifactSummarySidecar(
  from: string,
  to: string,
): void {
  if (!fs.existsSync(from)) return;
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    fs.copyFileSync(from, to);
    fs.unlinkSync(from);
  }
}
