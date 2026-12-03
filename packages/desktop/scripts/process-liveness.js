// 【補足】このファイルの役割: デスクトップのスモークテスト終了時（teardown）に、テスト中に起動した
// ランタイム（デーモン）のプロセスが残っていないかを判定する関数群。
// 呼び出し元: scripts/smoke-packaged.js の後片付け処理（`pids.filter(isTeardownTargetAlive)`）。
// 依存（kill / readStat / readDir / platform）は引数で差し替えられるようにしてあり、
// テスト（scripts/tests/desktop-smoke-teardown.test.js）では OS に触れずに各分岐を検証できる（依存性注入: DI）。
import fs from 'node:fs';

// Teardown-only probe, deliberately narrower than the canonical
// packages/core/src/utils/process-liveness.ts: it takes no `pid <= 0` guard,
// skips the zombie exclusion on the EPERM/EACCES arm, and reads a vanished
// /proc entry as dead — the safe answer when the question is whether this
// script's own runtime leaked.
//
// 日本語
// teardown 専用のプローブで、正規版の packages/core/src/utils/process-liveness.ts より意図的に狭い。
// `pid <= 0` のガードを持たず、EPERM/EACCES の分岐ではゾンビ除外をせず、消えた /proc エントリーを
// 「死んでいる」と読む — 「このスクリプト自身のランタイムが漏れて残っていないか」が問いである場合、それが安全な答えになる。
// 【補足】判定手順:
//   1. process.kill(pid, 0)（シグナル 0 は送信せず存在確認だけ行う）。例外なら、EPERM/EACCES
//      （存在するが権限がない）なら生存、それ以外（ESRCH など）なら死亡。
//   2. Linux 以外は 1 が成功した時点で生存とする。
//   3. Linux では /proc/<pid>/stat の状態フィールドを読み、'Z'（ゾンビ: 終了済みだが親に回収されていない）なら死亡扱い。
//      stat の 2 番目のフィールド（comm、コマンド名）は括弧で囲まれ空白や ')' を含み得るため、
//      最後の ')' を基準にその 2 文字後を状態文字として読む。形式が想定外なら安全側で生存とする。
//   4. stat の読み取りが ENOENT（プロセスが消えた）なら死亡、その他のエラーなら生存とする。
export function isProcessAlive(
  pid,
  {
    platform = process.platform,
    kill = process.kill,
    readStat = (statPath) => fs.readFileSync(statPath, 'utf8'),
  } = {},
) {
  try {
    kill(pid, 0);
  } catch (error) {
    // EPERM/EACCES: it exists under another owner.
    // EPERM/EACCES: 別の所有者のプロセスとして存在している。
    return error?.code === 'EPERM' || error?.code === 'EACCES';
  }
  if (platform !== 'linux') return true;
  try {
    const stat = readStat(`/proc/${pid}/stat`);
    const closingParen = stat.lastIndexOf(')');
    if (closingParen < 0 || stat[closingParen + 1] !== ' ') return true;
    return stat[closingParen + 2] !== 'Z';
  } catch (error) {
    return error?.code !== 'ENOENT';
  }
}

// A daemon record's pid is also its process group, and the group outlives the
// leader that recorded it: after the leader exits a bare pid probe answers
// "gone" while the group's children keep writing under the workspace.
//
// 日本語
// デーモンの記録にある pid はプロセスグループ ID でもあり、グループはそれを記録したリーダーより長生きする。
// リーダーが終了した後に単純な pid の確認をすると「消えた」と答えるが、グループの子プロセスは
// ワークスペース配下への書き込みを続けている。
// 【補足】そのため POSIX では kill(-pid, 0)（負の pid = プロセスグループ全体への存在確認）を使う。
//   - Windows: プロセスグループの概念が異なるので isProcessAlive にそのまま委譲
//   - ESRCH（該当なし）→ 死亡、EPERM/EACCES → 生存、その他のエラー → 単一 pid の確認にフォールバック
//   - グループが存在 → Linux 以外は生存、Linux は groupHasLiveMember でゾンビ以外のメンバーがいるかを調べる
export function isTeardownTargetAlive(
  pid,
  {
    platform = process.platform,
    kill = process.kill,
    readDir = (dir) => fs.readdirSync(dir),
    readStat = (statPath) => fs.readFileSync(statPath, 'utf8'),
  } = {},
) {
  if (platform === 'win32') return isProcessAlive(pid, { platform, kill });
  try {
    kill(-pid, 0);
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    if (error?.code === 'EPERM' || error?.code === 'EACCES') return true;
    return isProcessAlive(pid, { platform, kill });
  }
  // The group probe also answers for members that can no longer write: an
  // exited daemon the container's PID 1 has not reaped keeps its group
  // "alive" as a zombie, which would fail teardown on a runtime that is gone.
  //
  // 日本語
  // グループの確認は、もう書き込みができないメンバーについても「生存」と答えてしまう。コンテナの PID 1 が
  // 回収（reap）していない終了済みデーモンは、ゾンビとしてグループを「生存」状態に保つため、
  // 既に消えたランタイムなのに teardown が失敗してしまう。
  if (platform !== 'linux') return true;
  return groupHasLiveMember(pid, { readDir, readStat });
}

// 【補足】/proc 配下の全プロセスの stat を走査し、プロセスグループ pgid に属するメンバーを探す。
// ゾンビ以外のメンバーが 1 つでもいれば true。メンバーがゾンビだけなら false。
// メンバーが 1 つも見つからない場合は true（下の英語コメント参照）。
function groupHasLiveMember(pgid, { readDir, readStat }) {
  let entries;
  try {
    entries = readDir('/proc');
  } catch {
    // Membership unknown: keep the group probe's answer rather than ending a
    // drain on a failed scan.
    //
    // 日本語
    // メンバー構成が不明: 走査に失敗したことを理由に終了待ち（drain）を打ち切るのではなく、
    // グループ確認の答え（生存）を維持する。
    return true;
  }
  let members = 0;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let stat;
    try {
      stat = readStat(`/proc/${entry}/stat`);
    } catch {
      // The member exited between readdir and read, which is the wanted state.
      // readdir と読み取りの間にメンバーが終了した。これは望ましい状態。
      continue;
    }
    const closingParen = stat.lastIndexOf(')');
    if (closingParen < 0) continue;
    // `/proc/<pid>/stat` after `comm`: state, ppid, pgrp, ...
    // `/proc/<pid>/stat` の `comm` 以降のフィールド: state（状態）, ppid（親 PID）, pgrp（プロセスグループ ID）, ...
    // 【補足】fields[0] が状態、fields[2] がプロセスグループ ID。pgid と一致しないプロセスは無視する。
    const fields = stat
      .slice(closingParen + 2)
      .trim()
      .split(' ');
    if (fields.length < 3 || Number(fields[2]) !== pgid) continue;
    if (fields[0] !== 'Z') return true;
    members += 1;
  }
  // Nothing observed is not the same as "only zombies": when /proc hides the
  // group, the group probe that answered alive stays the better evidence.
  //
  // 日本語
  // 「何も観測できなかった」ことは「ゾンビしかいない」ことと同じではない。/proc からグループが見えない場合
  // （例: 別の PID 名前空間）は、「生存」と答えたグループ確認の方がより良い根拠であり続ける。
  // 【補足】つまり、ゾンビのメンバーを 1 つ以上数えた場合のみ false（全員ゾンビ）、0 件なら true を返す。
  return members === 0;
}
