/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// 【補足】このファイルの役割: スタンドアロン版の回帰テスト（scripts/test-standalone-runtimes.mjs）
// が使う Node/Bun のランタイムアーカイブを、ダイジェスト検証付きでダウンロードし、
// CI ランナー上のディレクトリにキャッシュする。期待するダイジェストは
// scripts/lib/standalone-runtime-pins.js で固定されている。
// キャッシュはあくまで高速化のためで、キャッシュ関連の失敗は呼び出し元に伝えない設計。
// 【補足】1 週間（ミリ秒）使われなかったキャッシュエントリを削除対象にするしきい値。
const UNUSED_ENTRY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Returns the bytes at `url` once `digest` of them equals `expected`. With a
 * `cacheDir`, a copy there is used only if it matches, and a fresh download is
 * written back. The cache only saves time: no cache failure reaches the caller.
 *
 * 日本語
 * `url` のバイト列を、`digest` で計算した値が `expected` と一致したときに返す。
 * `cacheDir` を指定した場合、そこにあるコピーは一致するときだけ使い、
 * 新しくダウンロードしたものは書き戻す。キャッシュは時間短縮のためだけのもので、
 * キャッシュ関連の失敗が呼び出し元に届くことはない。
 *
 * 【補足】処理の流れ:
 * 1. キャッシュにファイルがあり、ダイジェストが一致すれば mtime を更新して返す。
 * 2. なければ最大 3 回ダウンロードを試みる（各回 5 分のタイムアウト、
 *    失敗ごとに 5 秒 × 試行回数だけ待つ線形バックオフ）。3 回目の失敗は例外として投げる。
 * 3. 成功したら一時ファイルに書いてから rename でキャッシュに配置する。
 * `fetchImpl` と `sleep` はテスト（scripts/tests/runtime-archive-cache.test.js）で
 * 差し替えるための依存注入用パラメータ。
 */
export async function fetchVerifiedArchive(
  url,
  filename,
  { digest, expected },
  {
    cacheDir,
    fetchImpl = fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  const cached = cacheDir && path.join(cacheDir, filename);
  if (cached) {
    try {
      const bytes = fs.readFileSync(cached);
      if (digest(bytes) === expected) {
        console.log(`runtime archive reused from cache: ${cached}`);
        markUsed(cached);
        return bytes;
      }
      // Replaced by the download below.
      // 下のダウンロードで置き換えられる。
      console.log(`runtime archive in cache failed verification: ${cached}`);
    } catch {
      // Not cached yet, or unreadable: download it below.
      // まだキャッシュされていない、または読めない場合は下でダウンロードする。
    }
  }
  let bytes;
  for (let attempt = 1; !bytes; attempt++) {
    try {
      const response = await fetchImpl(url, {
        signal: AbortSignal.timeout(300_000),
      });
      assert.equal(
        response.status,
        200,
        `runtime download: ${url} returned ${response.status}`,
      );
      const body = Buffer.from(await response.arrayBuffer());
      // Verified per attempt: a truncated or stale body is retried like a
      // failed request.
      // 試行ごとに検証する。途中で切れた本文や古い本文は、失敗したリクエストと
      // 同様に再試行の対象になる。
      const actual = digest(body);
      assert(
        actual === expected,
        `runtime archive digest mismatch: ${url} is ${actual}, pinned ${expected}`,
      );
      bytes = body;
    } catch (error) {
      if (attempt === 3) throw error;
      // undici reports only "fetch failed"; the cause says why.
      // undici（Node 組み込み fetch の実装）は "fetch failed" としか報告しないので、
      // 原因（error.cause）もログに出す。
      const cause =
        error instanceof Error && error.cause instanceof Error
          ? ` (cause: ${error.cause.message})`
          : '';
      console.log(
        `runtime download attempt ${attempt} failed: ${error}${cause}`,
      );
      await sleep(attempt * 5_000);
    }
  }
  if (cached) {
    // Rename into place so a concurrent job never reads a partial file.
    // rename で配置することで、並行して動く別ジョブが書きかけのファイルを読まないようにする。
    // 【補足】同一ファイルシステム内の rename はアトミックなので、読み手は「旧ファイル」か
    // 「完成した新ファイル」のどちらかしか見ない。一時ファイル名に PID を含めて衝突を避ける。
    const partial = `${cached}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(partial, bytes);
      fs.renameSync(partial, cached);
      console.log(`runtime archive cached: ${cached}`);
    } catch (error) {
      try {
        fs.rmSync(partial, { force: true });
      } catch {
        // A directory that refused the write can refuse the cleanup too.
        // 書き込みを拒否したディレクトリは、後片付けも拒否することがある。
      }
      console.log(`runtime archive not cached: ${error}`);
    }
  }
  return bytes;
}

// 【補足】ファイルの更新日時（mtime）を現在時刻にして「最近使った」印を付ける。
// sweepRuntimeCache() はこの mtime を見て古いエントリを削除する。
function markUsed(file) {
  try {
    const now = new Date();
    fs.utimesSync(file, now, now);
  } catch {
    // The sweep below also spares the archives a run names as used.
    // mtime を更新できなくても、後述の sweep は実行中の run が used に挙げた
    // アーカイブを削除しないので問題ない。
  }
}

/**
 * Removes what no run has used for a week: archives that only other revisions
 * pin, and partial files a killed run left behind. Call it once a run has
 * fetched every archive it needs, naming them in `used`; until then, an
 * archive the run fetches later may look just as unused. Each fetch marks its
 * archive as used, so revisions still running keep theirs, and an in-flight
 * partial file is always newer than a week.
 *
 * 日本語
 * 1 週間どの実行にも使われていないものを削除する。対象は、他のリビジョンだけが
 * 固定しているアーカイブと、強制終了された実行が残した書きかけのファイル。
 * 実行に必要なアーカイブをすべて取得し終えてから、それらを `used` に挙げて呼ぶこと。
 * それより前に呼ぶと、後で取得する予定のアーカイブも未使用に見えてしまう。
 * 取得のたびにアーカイブには使用済みの印（mtime 更新）が付くので、
 * まだ実行中の他リビジョンのものは残り、書き込み中の一時ファイルは常に
 * 1 週間より新しいので消されない。
 */
export function sweepRuntimeCache(cacheDir, used) {
  let entries;
  try {
    entries = fs.readdirSync(cacheDir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    if (used.includes(entry)) continue;
    try {
      const file = path.join(cacheDir, entry);
      // Another job may have removed it since the listing.
      // 一覧取得後に別ジョブが削除している可能性がある（throwIfNoEntry: false で undefined が返る）。
      const stats = fs.statSync(file, { throwIfNoEntry: false });
      if (stats?.isFile() && now - stats.mtimeMs > UNUSED_ENTRY_MAX_AGE_MS) {
        fs.rmSync(file, { force: true });
      }
    } catch {
      // Sweeping only saves space; an entry it cannot remove does not stop
      // it from removing the rest.
      // sweep は容量節約のためだけのもの。削除できないエントリがあっても、
      // 残りの削除は続ける。
    }
  }
}
