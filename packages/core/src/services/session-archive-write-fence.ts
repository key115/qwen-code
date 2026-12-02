/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import lockfile from 'proper-lockfile';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';
import {
  SessionTranscriptChangedError,
  SessionWriterLostError,
} from './session-writer-lease.js';

// 【補足】このファイルの役割: セッションのトランスクリプト（会話記録ファイル）をアーカイブ・
// アーカイブ解除・削除する処理と、そのファイルへ追記する記録処理との間の「書き込みフェンス」。
// - `<トランスクリプト>.archive-generation` ファイルを、ロックファイル（proper-lockfile）の
//   対象かつ「世代（generation）」の値の保存先として兼用する。
// - アーカイブ等でファイルを移動する前に世代を新しい UUID に進める。記録側は書き込み前に
//   自分が覚えている世代と一致するか確認し、不一致なら SessionTranscriptChangedError で書き込みを止める。
// 主な呼び出し元: packages/core/src/services/chatRecordingService.ts（記録側）、
// packages/core/src/services/sessionService.ts（アーカイブ・削除側）。

// 【補足】acquireSessionArchiveWriteLock() が返すロックのハンドル。assertHeld() はロックが
// 奪われていない（compromised でない）ことを確認し、release() でロックを解放する。
interface ArchiveWriteLock {
  assertHeld(): void;
  release(): Promise<void>;
}

// 【補足】ロックが「古い（stale）」とみなされるまでの時間。ロックを持ったプロセスが落ちても、
// この時間を過ぎれば他プロセスがロックを取り直せる。
const ARCHIVE_LOCK_STALE_MS = 60_000;

// 【補足】世代ファイル兼ロック対象のパス。
function generationPath(activeTranscript: string): string {
  return `${activeTranscript}.archive-generation`;
}

// 【補足】proper-lockfile の共通オプション。realpath: false でシンボリックリンクを解決しない
// （対象ファイルがまだ存在しなくてもロックできる）。onCompromised はロックが他者に奪われた
// （更新が間に合わず stale 扱いされた等）ときに呼ばれる。
function lockOptions(onCompromised: () => void): lockfile.LockOptions {
  return { realpath: false, stale: ARCHIVE_LOCK_STALE_MS, onCompromised };
}

/**
 * Short storage mutation lock, not an exclusive lifetime writer lease.
 * Legacy recorders and archive maintenance keep their existing independent
 * ownership rules, but must agree about when the active pathname can move.
 *
 * 日本語
 * 短時間のストレージ変更用ロックであり、生存期間中ずっと排他的に保持する書き込みリース
 * （lease）ではない。旧来の記録処理とアーカイブ保守処理は、それぞれ既存の独立した所有ルールを
 * 保ったままでよいが、アクティブなパス名がいつ移動しうるかについては合意しなければならない。
 *
 * 【補足】retryContention: true のときは、他者がロック中（ELOCKED）でも stale 時間 + 2 秒の
 * 期限まで取得を繰り返す（proper-lockfile 自体の retries も 8 回、指数バックオフ付き）。
 * false なら proper-lockfile の retries（8 回）を使い切った時点でそのまま例外になる。`for (;;)` は無限ループ（Java の while (true) と同じ）。
 */
export async function acquireSessionArchiveWriteLock(
  activeTranscript: string,
  { retryContention = false } = {},
): Promise<ArchiveWriteLock> {
  let compromised = false;
  const options = {
    ...lockOptions(() => {
      compromised = true;
    }),
    retries: { retries: 8, factor: 2, minTimeout: 5, maxTimeout: 100 },
  };
  const lockPath = generationPath(activeTranscript);
  // proper-lockfile can round a new lock's mtime up when probing precision.
  // proper-lockfile は（ファイルシステムの時刻）精度を調べる際に、新しいロックの mtime を
  // 切り上げることがある。そのため期限には 2 秒の余裕を足している。
  const deadline = performance.now() + ARCHIVE_LOCK_STALE_MS + 2_000;
  let release: () => Promise<void>;
  for (;;) {
    try {
      release = await lockfile.lock(lockPath, options);
      break;
    } catch (error) {
      if (
        !retryContention ||
        (error as NodeJS.ErrnoException).code !== 'ELOCKED' ||
        performance.now() >= deadline
      ) {
        throw error;
      }
    }
  }
  return {
    assertHeld() {
      if (compromised) throw new SessionWriterLostError();
    },
    async release() {
      // A compromised lock is already released by proper-lockfile.
      // 奪われた（compromised）ロックは proper-lockfile によって既に解放されている。
      if (!compromised) await release().catch(() => {});
    },
  };
}

/** For the existing synchronous empty-file initialization and title seed. （既存の、同期的な空ファイル初期化とタイトルの初期書き込み用。） */
// 【補足】ロックを同期的に取得して mutate() を実行し、finally で必ず解放する
// （Java の try-finally によるロック解放と同じパターン）。`<T>` はジェネリクスで、
// mutate の戻り値の型をそのまま返す。
export function withSessionArchiveWriteLockSync<T>(
  activeTranscript: string,
  mutate: () => T,
): T {
  const release = lockfile.lockSync(
    generationPath(activeTranscript),
    lockOptions(() => {}),
  );
  try {
    return mutate();
  } finally {
    release();
  }
}

// 【補足】現在の世代（UUID 文字列）を読む。世代ファイルがまだ無い（一度もアーカイブ操作が
// 行われていない）場合は undefined。それ以外の読み込みエラーは呼び出し元へ再送出する。
export function readSessionArchiveGeneration(
  activeTranscript: string,
): string | undefined {
  try {
    return fs.readFileSync(generationPath(activeTranscript), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

/**
 * Publish a new epoch before moving/removing either copy. An old recorder
 * must remain fenced after unarchive brings the same inode back, or after
 * deletion removes the archived copy. A failed move may revoke old writers
 * but cannot restore their authority accidentally.
 *
 * 日本語
 * どちらかのコピーを移動/削除する前に、新しいエポック（世代）を公開する。古い記録処理は、
 * アーカイブ解除で同じ inode が戻ってきた後も、削除でアーカイブ側のコピーが消えた後も、
 * フェンスされた（書き込めない）ままでなければならない。移動に失敗した場合、古い書き込み側の
 * 権限を取り消すことはあっても、誤ってその権限を回復させることはない。
 * 【補足】世代ファイルはアトミックに書き換える（一時ファイルに書いてからリネーム）。
 * mode 0o600 は所有者のみ読み書き可、noFollow はシンボリックリンクをたどらない指定。
 */
export function advanceSessionArchiveGeneration(
  activeTranscript: string,
): void {
  atomicWriteFileSync(generationPath(activeTranscript), randomUUID(), {
    mode: 0o600,
    noFollow: true,
  });
}

// 【補足】記録処理が書き込む前に呼ぶ確認関数。覚えている世代と現在の世代が異なる場合、または
// 同名のファイルが archive/ ディレクトリに存在する（アーカイブ済み）場合は
// SessionTranscriptChangedError を投げて書き込みを止める。
export function assertSessionArchiveGeneration(
  activeTranscript: string,
  generation: string | undefined,
): void {
  if (readSessionArchiveGeneration(activeTranscript) !== generation) {
    throw new SessionTranscriptChangedError();
  }
  // Also fence snapshots archived before generations were introduced.
  // 世代の仕組みが導入される前にアーカイブされたスナップショットもフェンスする。
  try {
    fs.statSync(
      path.join(
        path.dirname(activeTranscript),
        'archive',
        path.basename(activeTranscript),
      ),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new SessionTranscriptChangedError();
}
