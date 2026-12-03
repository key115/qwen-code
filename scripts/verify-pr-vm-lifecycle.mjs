#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Host-side lifecycle helper for microVM and provider-VM `/verify-pr` rounds:
 *
 *   1. `reap` — idempotently stops a run's verified VMM/helper PIDs (never by
 *      broad process name), removes working disks/sockets inside explicitly
 *      approved roots, and revokes the per-round token file (§7.3).
 *   2. `finalize` — builds and atomically writes launcher-owned
 *      `execution-record.json` from a host-held `prepare` snapshot, verifies
 *      live worker absence and `checkExecutionRecord()`, and writes host
 *      `boundary.json` into the artifact dir ONLY when every gate passes
 *      (D9/D10).
 *
 * Exit codes:
 *   0  reap succeeded, or finalize wrote execution-record.json + boundary.json
 *   1  reap encountered errors, or finalize blocked fail-closed (no boundary.json)
 *   2  usage error
 *
 * 日本語
 * microVM およびプロバイダー VM で行う `/verify-pr` ラウンドの、ホスト側ライフサイクル補助ツール:
 *
 *   1. `reap`（回収）— 冪等（idempotent）に動作し、そのラン（run）の検証済み VMM/ヘルパーの PID だけを
 *      停止する（プロセス名で広く kill することは決してない）。明示的に承認されたルート配下の
 *      作業ディスクやソケットを削除し、ラウンドごとのトークンファイルを失効（revoke）させる（§7.3）。
 *   2. `finalize`（確定）— ホストが保持する `prepare` スナップショットからランチャー所有の
 *      `execution-record.json` を組み立てて原子的に書き込み、ワーカーが生存していないことと
 *      `checkExecutionRecord()` の検証を行い、すべてのゲートを通過した場合「だけ」ホストの
 *      `boundary.json` をアーティファクトディレクトリへ書き込む（D9/D10）。
 *
 * 終了コード:
 *   0  reap が成功した、または finalize が execution-record.json と boundary.json を書き込んだ
 *   1  reap でエラーが発生した、または finalize が fail-closed で中止した（boundary.json は書かない）
 *   2  使い方（引数）の誤り
 */

// 【補足】このファイルの役割:
// - PR のコードを隔離 VM で実行する `/verify-pr` の「後片付け」と「実行証跡の確定」を担う。
// - 主な呼び出し元は scripts/verify-pr-vm-runner.mjs の runHardwareRound()。ラン開始時に
//   writeOwnershipRecord() で「このランが所有するリソース（PID、ディスク、ソケット、トークン）」を記録し、
//   終了時やクラッシュ後に reapOwnership() でそれだけを回収、最後に buildExecutionRecord() と
//   writeExecutionRecordAndBoundary() で証跡を確定する。
// - isPathWithinApprovedRoots() は scripts/verify-pr-vm-host.mjs と scripts/verify-pr-vm-image.mjs からも
//   import される共通のパス検証関数。
// - boundary.json は「このラウンドはハードウェア隔離された環境で実行され、正しく破棄された」という宣言で、
//   後続のレビュー判定がこれを信頼する。そのため少しでも疑わしければ書かない（fail closed）設計になっている。
// - テストは scripts/tests/verify-pr-vm-lifecycle.test.js。

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { isEntryPoint } from './lib/entry-point.js';
import { checkExecutionRecord, isFilesystemRoot } from './verify-pr-check.mjs';

// 【補足】JSON ファイルのスキーマ名。読み込み時に一致しなければ未対応として拒否する（バージョン管理用）。
export const OWNERSHIP_SCHEMA = 'verify-pr-ownership-v1';
export const EXECUTION_RECORD_SCHEMA = 'verify-pr-exec-record-v1';

const SHA256_RE = /^[0-9a-f]{64}$/;

const HELP = `Usage:
  node scripts/verify-pr-vm-lifecycle.mjs reap --ownership <file> --approved-root <dir> [--approved-root <dir>...] [--out-report <file>]
  node scripts/verify-pr-vm-lifecycle.mjs finalize --context <host-snapshot> --context-sha256 <64-hex> --launcher-dir <dir> --artifact-dir <dir> --meta <json-file> [--no-verify-live-pid]

Subcommands:
  reap      Idempotently stop verified worker/helper PIDs, remove approved
            working disks/sockets, and mark the per-round token revoked.
  finalize  Write launcher-owned execution-record.json, verify it against
            checkExecutionRecord() (plus live worker absence for local VMMs),
            and emit boundary.json only on a clean pass.
`;

// 【補足】同期的にスレッドを止める sleep。Node.js には Java の Thread.sleep() に当たる同期 API が無いため、
// Atomics.wait()（共有メモリ上の値が変わるまで待つ API）を「誰も値を変えない」状態で呼び、
// タイムアウトまでブロックさせるテクニックを使っている。プロセス停止の待ち合わせループで使う。
function sleepMs(ms) {
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, ms);
}

function withinPrefix(root, target) {
  return (
    target === root || target.startsWith(root.endsWith(sep) ? root : root + sep)
  );
}

// 【補足】パスの「末尾以外」のシンボリックリンクを実パスに解決し、末尾要素はそのまま残す。
// 親ディレクトリがまだ存在しない場合は、存在する最も近い祖先まで遡って realpath し、
// 存在しない部分（tail）を後ろに付け直す。末尾を解決しないのは、末尾自体がリンクの場合に
// 「リンク先」ではなく「リンクそのもの」を判定・削除対象にしたいため。
function resolveParentPreservingLeaf(absPath) {
  const leaf = absPath.slice(dirname(absPath).length).replace(/^[\\/]+/, '');
  let cursor = dirname(absPath);
  const tail = [];
  while (true) {
    try {
      const real = realpathSync(cursor);
      return tail.length > 0
        ? join(real, ...tail.reverse(), leaf)
        : join(real, leaf);
    } catch {
      const next = dirname(cursor);
      if (next === cursor) return absPath;
      tail.push(cursor.slice(next.length).replace(/^[\\/]+/, ''));
      cursor = next;
    }
  }
}

/**
 * Checks that `targetPath` resides strictly under one of `approvedRoots`
 * without following a symlink at the final leaf. Rejects filesystem roots as
 * approved prefixes.
 *
 * 日本語
 * `targetPath` が `approvedRoots` のいずれかの「厳密に配下」（ルート自身は不可）にあるかを、
 * 末尾要素のシンボリックリンクは辿らずに確認する。ファイルシステムのルート（`/` など）を
 * 承認プレフィックスとして指定しても無視する。
 * 【補足】`--approved-root /` のような誤設定で、任意のファイルが削除対象になる事故を防ぐ。
 */
export function isPathWithinApprovedRoots(targetPath, approvedRoots = []) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') return false;
  if (!Array.isArray(approvedRoots) || approvedRoots.length === 0) return false;
  const candidate = resolveParentPreservingLeaf(resolve(targetPath));
  for (const root of approvedRoots) {
    if (typeof root !== 'string' || root.trim() === '') continue;
    let resolvedRoot = resolve(root);
    try {
      resolvedRoot = realpathSync(resolvedRoot);
    } catch {
      // Keep lexical resolved path when root does not exist yet.
      // ルートがまだ存在しない場合は、文字列上で解決したパスをそのまま使う。
    }
    if (isFilesystemRoot(resolvedRoot)) continue;
    if (candidate !== resolvedRoot && withinPrefix(resolvedRoot, candidate)) {
      return true;
    }
  }
  return false;
}

const MAX_RECORD_BYTES = 16 * 1024 * 1024;

// 【補足】ownership.json / コンテキスト / メタ情報などの入力ファイルを安全に読む。
// シンボリックリンク、通常ファイル以外、ハードリンク数 2 以上、16MiB 超はすべて拒否する。
// 例外を投げずに { error, text } を返すので、呼び出し側はエラー文字列をそのままレポートに載せられる
// （Go 風の「エラーを値として返す」スタイル）。
function readSingleLinkRegularFile(filePath) {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (error) {
    return { error: `unreadable:${error.code ?? 'ENOENT'}`, text: null };
  }
  if (st.isSymbolicLink()) return { error: 'symlink', text: null };
  if (!st.isFile()) return { error: 'non-regular', text: null };
  if (st.nlink !== 1)
    return { error: `hardlink-alias:${st.nlink}`, text: null };
  if (st.size > MAX_RECORD_BYTES) return { error: 'too-large', text: null };
  try {
    return { error: null, text: readFileSync(filePath, 'utf8') };
  } catch (error) {
    return { error: `read-failed:${error.code ?? 'EIO'}`, text: null };
  }
}

// 【補足】writeAtomicPrivate(): 所有者だけが読める（0600）ファイルを原子的に書き込む。
// 1. 既存ファイルがシンボリックリンク・非通常ファイル・多重リンクなら上書きを拒否（リンク経由の改ざん防止）。
// 2. 同じディレクトリに「<名前>.<pid>.<連番>.tmp」を書き、renameSync で置き換える。
//    rename は同一ファイルシステム内で原子的なので、読み手が書きかけの JSON を見ることがない。
// atomicTmpSeq は同一プロセス内で一時ファイル名が衝突しないための連番。
let atomicTmpSeq = 0;

function writeAtomicPrivate(filePath, content) {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
      throw new Error(
        `refusing to overwrite symlink, non-regular, or multi-link file: ${filePath}`,
      );
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  atomicTmpSeq += 1;
  const tmp = `${filePath}.${process.pid}.${atomicTmpSeq}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, filePath);
}

/**
 * Inspects whether `pid` is genuinely alive (excluding zombie/dead states so
 * an unwaited child does not look alive to `kill(pid, 0)`).
 *
 * 日本語
 * `pid` が本当に生きているかを調べる（ゾンビ/終了済み状態は除外する。親に回収（wait）されていない
 * 子プロセスは `kill(pid, 0)` では生きているように見えてしまうため）。
 * 【補足】手順: (1) `kill(pid, 0)`（シグナル 0 は存在確認だけ）で ESRCH なら不在。EPERM は
 * 「別ユーザーのプロセスとして存在」なので続行。(2) Linux では /proc/<pid>/stat の状態欄
 * （コマンド名の `)` の後）が Z/X/x ならゾンビ/終了済み。(3) それ以外の OS（macOS）では `ps` で確認。
 * pid <= 1（init など）は常に「生きていない」扱いにし、誤って kill 対象にしない。
 */
export function inspectPidState(pid) {
  if (!Number.isInteger(pid) || pid <= 1) {
    return { alive: false, zombie: false };
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return { alive: false, zombie: false };
    // EPERM means the process exists under another UID; fall through to state check.
    // EPERM は「別 UID のプロセスとして存在する」という意味なので、状態チェックへ進む。
  }
  if (process.platform === 'linux') {
    try {
      const statText = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const idx = statText.lastIndexOf(')');
      if (idx !== -1) {
        const state = statText
          .slice(idx + 1)
          .trim()
          .split(/\s+/)[0];
        if (state === 'Z' || state === 'X' || state === 'x') {
          return { alive: false, zombie: true };
        }
      }
    } catch {
      return { alive: false, zombie: false };
    }
    return { alive: true, zombie: false };
  }
  const ps = spawnSync('ps', ['-p', String(pid), '-o', 'state='], {
    encoding: 'utf8',
  });
  if (ps.status !== 0 || ps.stdout.trim() === '') {
    return { alive: false, zombie: false };
  }
  if (ps.stdout.trim().startsWith('Z')) {
    return { alive: false, zombie: true };
  }
  return { alive: true, zombie: false };
}

/** Returns observed `{ exe, cmdline }` for a live `pid`, or `null` if absent/zombie. （生きている `pid` について観測した `{ exe, cmdline }` を返す。不在/ゾンビなら `null`） */
// 【補足】PID は OS に再利用されるため、「記録した PID が今も同じプログラムか」を確かめるのに使う。
// Linux は /proc/<pid>/exe（実行ファイルへのリンク）と /proc/<pid>/cmdline（NUL 区切りの引数）、
// macOS は `ps -o state=,comm=,args=` を読む。結果は identityMatches() で期待トークンと照合される。
export function inspectPidIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (process.platform === 'linux') {
    if (!inspectPidState(pid).alive) return null;
    if (!existsSync(`/proc/${pid}`)) return null;
    let exe = '';
    let cmdline = '';
    try {
      exe = realpathSync(`/proc/${pid}/exe`);
    } catch {
      // Unreadable exe link (e.g. cross-UID or exiting).
      // exe リンクが読めない（別 UID のプロセス、または終了処理中など）。
    }
    try {
      cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
        .replace(/\0+/g, ' ')
        .trim();
    } catch {
      // Ignore unreadable cmdline.
      // 読めない cmdline は無視する。
    }
    if (exe === '' && cmdline === '' && !inspectPidState(pid).alive) {
      return null;
    }
    return { exe, cmdline };
  }
  const ps = spawnSync('ps', ['-p', String(pid), '-o', 'state=,comm=,args='], {
    encoding: 'utf8',
  });
  if (ps.status !== 0 || ps.stdout.trim() === '') return null;
  const raw = ps.stdout.trim();
  const firstSpace = raw.search(/\s/);
  if (firstSpace === -1) return null;
  const state = raw.slice(0, firstSpace);
  if (state.startsWith('Z')) return null;
  const line = raw.slice(firstSpace + 1).trim();
  if (!line) return null;
  const space = line.indexOf(' ');
  const exe = space === -1 ? line : line.slice(0, space);
  const cmdline = space === -1 ? line : line.slice(space + 1).trim();
  return { exe, cmdline };
}

// 【補足】観測した exe と cmdline を連結した文字列に、期待トークン（例: 'firecracker'）のどれかが
// 含まれていれば一致とみなす。トークンが空なら常に不一致（＝ kill しない）で、安全側に倒している。
function identityMatches(observed, expectedTokens) {
  if (!Array.isArray(expectedTokens) || expectedTokens.length === 0) {
    return false;
  }
  const haystack = `${observed?.exe ?? ''} ${observed?.cmdline ?? ''}`;
  return expectedTokens.some(
    (token) =>
      typeof token === 'string' && token !== '' && haystack.includes(token),
  );
}

/** Atomically writes a run's `ownership.json` for crash recovery. （クラッシュ後の回復用に、ランの `ownership.json` を原子的に書き込む） */
// 【補足】runner がプロセスを起動するたびに更新される。runner 自身が異常終了しても、後から
// `reap --ownership <file>` を実行すればこの記録を頼りにリソースを回収できる。
// `...record` はスプレッド構文で、record の全プロパティを payload へ展開する。
export function writeOwnershipRecord(ownershipPath, record) {
  const payload = {
    schemaVersion: OWNERSHIP_SCHEMA,
    ...record,
  };
  writeAtomicPrivate(ownershipPath, `${JSON.stringify(payload, null, 2)}\n`);
}

// 【補足】ここから 3 つはプロセスグループ（process group）操作のヘルパー。プロセスグループとは、
// 親とその子孫プロセスをまとめて扱う Unix の単位で、`kill(-pgid, sig)`（負の値）でグループ全体へ
// シグナルを送れる。VMM が子プロセスを生んでいても取りこぼさず停止するために使う。
// readProcessGroupId(): `ps -o pgid=` で pid の所属グループ ID を得る（取得できなければ null）。
// hasLiveProcessGroupMember(): グループにゾンビ以外のメンバーがいるか（ps 失敗時は null）。
// signalProcessGroup(): グループへシグナルを送り 'sent' / 'absent' / 'error' を返す。
function readProcessGroupId(pid) {
  const result = spawnSync('ps', ['-p', String(pid), '-o', 'pgid='], {
    encoding: 'utf8',
  });
  if (result.status !== 0) return null;
  const groupId = Number(result.stdout.trim());
  return Number.isInteger(groupId) && groupId > 0 ? groupId : null;
}

function hasLiveProcessGroupMember(groupId) {
  const members = spawnSync('ps', ['-eo', 'pgid=,stat='], {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
  if (members.status !== 0) return null;
  return members.stdout.split('\n').some((line) => {
    const match = line.match(/^\s*(\d+)\s+(\S+)/);
    return match && Number(match[1]) === groupId && !/^[ZX]/.test(match[2]);
  });
}

function signalProcessGroup(groupId, signal, label, report) {
  try {
    process.kill(-groupId, signal);
    return 'sent';
  } catch (error) {
    if (
      error.code === 'ESRCH' ||
      (error.code === 'EPERM' && hasLiveProcessGroupMember(groupId) === false)
    ) {
      return 'absent';
    }
    report.errors.push(
      `process-group-${signal.toLowerCase()}-failed:${label}:${groupId}:${error.code}`,
    );
    return 'error';
  }
}

// 【補足】ランが所有するプロセスグループを停止する。
// 1. 安全確認: 不正なグループ ID、自分自身のグループ、PID とグループ ID の不一致はすべて拒否
//    （自分を含むグループを kill すると reap 自体が死んでしまう）。
// 2. SIGTERM（穏当な終了要求）を送り、graceMs の間 25ms 間隔で生存確認。
// 3. まだ残っていれば SIGKILL（強制終了）を送る。
// 結果やエラーは report（呼び出し元の reapOwnership が作るレポート）に追記する。
function stopOwnedProcessGroup(groupId, label, graceMs, report) {
  if (!Number.isInteger(groupId) || groupId <= 1) {
    report.errors.push(`invalid-process-group:${label}:${groupId}`);
    return;
  }
  const ownGroup = readProcessGroupId(process.pid);
  if (ownGroup === null) {
    report.errors.push(`process-group-self-probe-failed:${label}`);
    return;
  }
  if (groupId === process.pid || groupId === ownGroup) {
    report.errors.push(`refusing-own-process-group:${label}:${groupId}`);
    return;
  }
  const observedGroup = readProcessGroupId(groupId);
  if (observedGroup !== null && observedGroup !== groupId) {
    report.errors.push(`process-group-mismatch:${label}:${groupId}`);
    return;
  }
  // The supervisor may already have exited while its group still contains
  // workers. Only the trusted launcher writes this run-owned group id.
  // スーパーバイザー（親プロセス）は既に終了していても、そのグループにワーカーが残っている場合がある。
  // このラン所有のグループ ID を書き込むのは信頼できるランチャーだけである。
  if (signalProcessGroup(groupId, 'SIGTERM', label, report) !== 'sent') {
    return;
  }
  const deadline = Date.now() + graceMs;
  let present = true;
  while (Date.now() < deadline && present) {
    try {
      process.kill(-groupId, 0);
      sleepMs(25);
    } catch (error) {
      if (error.code === 'ESRCH') present = false;
      else if (
        error.code === 'EPERM' &&
        hasLiveProcessGroupMember(groupId) === false
      ) {
        // macOS may use EPERM for a zombie-only group.
        // macOS ではゾンビだけになったグループに対して EPERM を返すことがある。
        present = false;
      } else {
        report.errors.push(
          `process-group-probe-failed:${label}:${groupId}:${error.code}`,
        );
        return;
      }
    }
  }
  if (!present) return;
  if (signalProcessGroup(groupId, 'SIGKILL', label, report) === 'sent') {
    report.processes.push({ label, pid: groupId, action: 'group-killed' });
  }
}

function stopVerifiedPid(
  entry,
  label,
  report,
  { graceMs, killWaitMs, probes = null },
) {
  // `probes` is a test seam for the live-then-dead window; production callers
  // omit it and keep the real process probes.
  // `probes` は「生きている → 直後に死ぬ」という時間窓を再現するためのテスト用の差し込み口（test seam）。
  // 本番の呼び出し元は省略し、実際のプロセス調査関数をそのまま使う。
  // 【補足】stopVerifiedPid() の全体像:
  // 1. processGroupId が記録されていて PID が生存し、身元（identity）も一致すれば、まずグループ全体を停止。
  // 2. PID 単体について: 不正値・自分自身は拒否。既に不在なら 'already-absent'。
  // 3. 身元が一致しなければ kill しない（PID が再利用され別プロセスになっている可能性があるため）。
  //    ただし照合中に死んだだけなら不在扱い。
  // 4. SIGTERM → graceMs 待つ → SIGKILL → killWaitMs 待つ。それでも生きていればエラー。
  // 各段階の結果を report.processes / report.errors に記録する。
  const inspectState = probes?.state ?? inspectPidState;
  const inspectIdentity = probes?.identity ?? inspectPidIdentity;
  const pid = entry?.pid;
  const expectedTokens = entry?.expectedExeTokens ?? [];
  if (
    entry?.processGroupId !== undefined &&
    Number.isInteger(pid) &&
    pid > 1 &&
    inspectState(pid).alive
  ) {
    const observed = inspectIdentity(pid);
    if (observed && !identityMatches(observed, expectedTokens)) {
      if (!inspectState(pid).alive) {
        report.processes.push({ label, pid, action: 'already-absent' });
        return;
      }
      report.errors.push(
        `pid-identity-mismatch:${label}:${pid}:observed=${observed.exe}`,
      );
      return;
    }
    if (observed) {
      stopOwnedProcessGroup(entry.processGroupId, label, graceMs, report);
    }
  }
  if (!Number.isInteger(pid) || pid <= 1) {
    report.errors.push(`invalid-pid:${label}:${pid}`);
    return;
  }
  if (pid === process.pid) {
    report.errors.push(`refusing-self-pid:${label}:${pid}`);
    return;
  }
  if (!inspectState(pid).alive) {
    report.processes.push({ label, pid, action: 'already-absent' });
    return;
  }
  const observed = inspectIdentity(pid);
  if (!observed) {
    report.processes.push({ label, pid, action: 'already-absent' });
    return;
  }
  if (!identityMatches(observed, expectedTokens)) {
    if (!inspectState(pid).alive) {
      report.processes.push({ label, pid, action: 'already-absent' });
      return;
    }
    report.errors.push(
      `pid-identity-mismatch:${label}:${pid}:observed=${observed.exe}`,
    );
    report.processes.push({
      label,
      pid,
      action: 'refused-identity-mismatch',
      observed,
    });
    return;
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    if (error.code === 'ESRCH') {
      report.processes.push({ label, pid, action: 'already-absent' });
      return;
    }
    report.errors.push(`sigterm-failed:${label}:${pid}:${error.code}`);
    return;
  }

  const termDeadline = Date.now() + graceMs;
  while (Date.now() < termDeadline) {
    if (!inspectState(pid).alive) {
      report.processes.push({ label, pid, action: 'terminated' });
      return;
    }
    sleepMs(25);
  }

  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if (error.code === 'ESRCH') {
      report.processes.push({ label, pid, action: 'terminated' });
      return;
    }
    report.errors.push(`sigkill-failed:${label}:${pid}:${error.code}`);
    return;
  }

  const killDeadline = Date.now() + killWaitMs;
  while (Date.now() < killDeadline) {
    if (!inspectState(pid).alive) {
      report.processes.push({ label, pid, action: 'killed' });
      return;
    }
    sleepMs(50);
  }

  report.errors.push(`pid-still-alive-after-sigkill:${label}:${pid}`);
  report.processes.push({ label, pid, action: 'still-alive' });
}

// 【補足】承認ルート配下のパスだけを削除する。ディレクトリは rmdir（空でなければ失敗＝中身ごと
// 消す事故を防ぐ）、それ以外（ファイル、ソケット、リンク）は unlink。リンクはリンク自体だけを消す。
// 既に無ければ 'already-absent' として成功扱い（何度実行しても同じ結果になる＝冪等）。
function removeApprovedPath(targetPath, label, approvedRoots, report) {
  if (!isPathWithinApprovedRoots(targetPath, approvedRoots)) {
    report.errors.push(`unapproved-path:${label}:${targetPath}`);
    return;
  }
  let st;
  try {
    st = lstatSync(targetPath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      report.paths.push({ label, path: targetPath, action: 'already-absent' });
      return;
    }
    report.errors.push(`stat-failed:${label}:${targetPath}:${error.code}`);
    return;
  }
  try {
    if (st.isDirectory() && !st.isSymbolicLink()) {
      rmdirSync(targetPath);
    } else {
      unlinkSync(targetPath);
    }
    report.paths.push({ label, path: targetPath, action: 'removed' });
  } catch (error) {
    report.errors.push(`remove-failed:${label}:${targetPath}:${error.code}`);
  }
}

// 【補足】ラウンドごとのトークン状態ファイル（ゲストがモデル API プロキシを使うための資格情報の状態）に
// `revoked: true` を書き込んで失効させる。scripts/verify-pr-model-proxy.mjs の isTokenFileRevoked() が
// このフラグを見て、以降のリクエストを拒否する。ファイルは削除せず失効フラグを付けるので、
// 監査用に「誰が・いつ失効させたか」（revokedBy / revokedAt）が残る。JSON が壊れていても失効は行う。
function revokeApprovedToken(tokenPath, approvedRoots, report) {
  if (!isPathWithinApprovedRoots(tokenPath, approvedRoots)) {
    report.errors.push(`unapproved-path:token:${tokenPath}`);
    return;
  }
  let st;
  try {
    st = lstatSync(tokenPath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      report.token = { path: tokenPath, action: 'already-absent' };
      return;
    }
    report.errors.push(`stat-failed:token:${tokenPath}:${error.code}`);
    return;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    report.errors.push(`invalid-token-file:${tokenPath}`);
    return;
  }
  let data = {};
  try {
    const parsed = JSON.parse(readFileSync(tokenPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      data = parsed;
    }
  } catch {
    data = {};
  }
  if (data.revoked === true) {
    report.token = { path: tokenPath, action: 'already-revoked' };
    return;
  }
  data.revoked = true;
  data.revokedBy = 'verify-pr-vm-lifecycle';
  data.revokedAt = new Date().toISOString();
  writeAtomicPrivate(tokenPath, `${JSON.stringify(data, null, 2)}\n`);
  report.token = { path: tokenPath, action: 'revoked' };
}

// 【補足】Firecracker（AWS 製の軽量 microVM モニター）のワーカー PID を /proc から探し直す。
// ownership.json に記録された PID が古い（例: jailer 経由の起動で実際の VMM の PID が記録時と違う）場合の
// 回復用。次の条件をすべて満たすプロセスを候補にする:
//   exe 名が期待トークンと一致 / ゾンビでない / UID が vmmUid と一致 / 引数に `--id <runId>` がある。
// 候補が 2 つ以上なら曖昧としてエラー（誤って別ランの VM を kill しないため）。
// Linux 以外や firecracker 以外のバックエンドでは何もしない。procRoot/platform はテスト用に差し替え可能。
export function resolveFirecrackerWorkerPid(
  record,
  { procRoot = '/proc', platform = process.platform } = {},
) {
  const token =
    record.expectedExeTokens?.[0] ?? record.worker?.expectedExeTokens?.[0];
  if (
    platform !== 'linux' ||
    record.backend !== 'firecracker' ||
    typeof token !== 'string' ||
    token === '' ||
    token.includes('/') ||
    !Number.isInteger(record.vmmUid) ||
    record.vmmUid <= 0 ||
    typeof record.runId !== 'string' ||
    record.runId === ''
  ) {
    return { pid: null, error: null };
  }
  const candidates = [];
  let entries;
  try {
    entries = readdirSync(procRoot);
  } catch (error) {
    return { pid: null, error: `firecracker-proc-enumeration:${error.code}` };
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid <= 1 || pid === process.pid) continue;
    try {
      const exe = readlinkSync(join(procRoot, entry, 'exe'));
      if (exe !== token && !exe.endsWith(`/${token}`)) continue;
      const status = readFileSync(join(procRoot, entry, 'status'), 'utf8');
      const stateLine = status
        .split('\n')
        .find((line) => line.startsWith('State:'));
      if (stateLine && /^State:\s+[ZX]/.test(stateLine)) continue;
      const uidLine = status
        .split('\n')
        .find((line) => line.startsWith('Uid:'));
      if (Number(uidLine?.split(/\s+/)[1]) !== record.vmmUid) continue;
      const argv = readFileSync(join(procRoot, entry, 'cmdline'), 'utf8').split(
        '\0',
      );
      if (
        !argv.some(
          (arg, index) => arg === '--id' && argv[index + 1] === record.runId,
        )
      ) {
        continue;
      }
      candidates.push(pid);
    } catch {
      // A process can exit between /proc enumeration and identity reads.
      // /proc の列挙から身元情報の読み取りまでの間にプロセスが終了することがある。
    }
  }
  if (candidates.length > 1) {
    return {
      pid: null,
      error: `firecracker-worker-recovery-ambiguous:${record.runId}`,
    };
  }
  return { pid: candidates[0] ?? null, error: null };
}

/**
 * Idempotently reaps only the resources named in `ownershipPath`.
 * Refuses to kill PIDs whose executable identity does not match or to touch
 * paths outside `approvedRoots`.
 *
 * 日本語
 * `ownershipPath` に記載されたリソースだけを冪等に回収する。実行ファイルの身元が一致しない
 * PID の kill や、`approvedRoots` 外のパスへの操作は拒否する。
 * 【補足】処理の流れ:
 * 1. approvedRoots からファイルシステムルートを除外。1 つも残らなければ失敗。
 * 2. ownership.json を安全に読み、JSON とスキーマを検証。
 * 3. Firecracker の場合は resolveFirecrackerWorkerPid() で実ワーカー PID を探し直し、記録と違えば
 *    記録上の古い PID（まだ生きていれば）をヘルパー扱いに回し、ワーカーを差し替える。
 * 4. ワーカー → ヘルパー → 作業ディスク → ソケット → ソケットディレクトリ → トークン失効の順に処理。
 *    （プロセスを先に止めないと、使用中のソケット等を消すことになる）
 * 5. エラーが 1 つも無ければ status='reaped'、あれば 'failed'。
 * 例外は投げず、常にレポートオブジェクトを返す。runner の runHardwareRound() と CLI の `reap` から呼ばれる。
 */
export function reapOwnership(
  ownershipPath,
  { approvedRoots = [], graceMs = 500, killWaitMs = 5000, probes = null } = {},
) {
  const validRoots = approvedRoots.filter((r) => {
    if (typeof r !== 'string' || r.trim() === '') return false;
    let resolvedRoot = resolve(r);
    try {
      resolvedRoot = realpathSync(resolvedRoot);
    } catch {
      // Keep lexical resolved path.
      // 文字列上で解決したパスをそのまま使う。
    }
    return !isFilesystemRoot(resolvedRoot);
  });
  if (validRoots.length === 0) {
    return {
      status: 'failed',
      runId: null,
      backend: null,
      processes: [],
      paths: [],
      token: null,
      errors: ['approvedRoots must contain at least one non-root directory'],
    };
  }

  const read = readSingleLinkRegularFile(ownershipPath);
  if (read.error) {
    return {
      status: 'failed',
      runId: null,
      backend: null,
      processes: [],
      paths: [],
      token: null,
      errors: [`ownership-${read.error}`],
    };
  }
  let record;
  try {
    record = JSON.parse(read.text);
  } catch {
    return {
      status: 'failed',
      runId: null,
      backend: null,
      processes: [],
      paths: [],
      token: null,
      errors: ['ownership-invalid-json'],
    };
  }
  if (!record || record.schemaVersion !== OWNERSHIP_SCHEMA) {
    return {
      status: 'failed',
      runId: null,
      backend: null,
      processes: [],
      paths: [],
      token: null,
      errors: ['ownership-unsupported-schema'],
    };
  }

  const recovery = resolveFirecrackerWorkerPid(record);
  if (recovery.pid && recovery.pid !== record.worker?.pid) {
    if (
      Number.isInteger(record.worker?.pid) &&
      record.worker.pid > 1 &&
      inspectPidState(record.worker.pid).alive
    ) {
      record.helpers = Array.isArray(record.helpers)
        ? [...record.helpers, record.worker]
        : [record.worker];
    }
    record.worker = {
      ...record.worker,
      pid: recovery.pid,
      expectedExeTokens:
        record.worker?.expectedExeTokens ?? record.expectedExeTokens ?? [],
      // 【補足】見つけ直した PID は記録時のプロセスグループに属するとは限らないため、グループ停止を無効化する。
      processGroupId: undefined,
    };
  }

  const report = {
    status: 'reaped',
    runId: record.runId ?? null,
    backend: record.backend ?? null,
    resolvedWorkerPid: recovery.pid,
    processes: [],
    paths: [],
    token: null,
    errors: recovery.error ? [recovery.error] : [],
  };

  if (record.worker && typeof record.worker === 'object') {
    stopVerifiedPid(record.worker, 'worker', report, {
      graceMs,
      killWaitMs,
      probes,
    });
  }
  if (Array.isArray(record.helpers)) {
    record.helpers.forEach((helper, idx) => {
      stopVerifiedPid(helper, `helper-${idx}`, report, {
        graceMs,
        killWaitMs,
        probes,
      });
    });
  }
  if (record.workDiskPath) {
    removeApprovedPath(record.workDiskPath, 'work-disk', validRoots, report);
  }
  if (Array.isArray(record.socketPaths)) {
    record.socketPaths.forEach((sock, idx) => {
      removeApprovedPath(sock, `socket-${idx}`, validRoots, report);
    });
  }
  if (record.socketDir) {
    removeApprovedPath(record.socketDir, 'socket-dir', validRoots, report);
  }
  if (record.tokenFile) {
    revokeApprovedToken(record.tokenFile, validRoots, report);
  }

  report.status = report.errors.length === 0 ? 'reaped' : 'failed';
  return report;
}

/**
 * Builds a canonical `execution-record.json` object from a host-held `prepare`
 * snapshot and observed runtime/teardown metadata.
 *
 * 日本語
 * ホストが保持する `prepare` スナップショットと、観測した実行時・破棄時のメタデータから、
 * 正規形の `execution-record.json` オブジェクトを組み立てる。
 * 【補足】contextSnapshot は PR 情報（repo, pr, baseRefOid, headRefOid, 信頼分類）を含む準備段階の
 * スナップショット。その中の trustClassification が別コミット（古い headRefOid）のものなら、
 * 古い信頼判定を流用する事故なので例外を投げる。
 * バックエンドごとに追加項目が異なる: firecracker/vfkit（ローカル microVM）はカーネル/rootfs の
 * ダイジェストとワーカー PID 情報、provider-vm（クラウドの VM）はプロバイダー側のライフサイクル情報。
 * CLI の `finalize` では meta JSON の内容がそのまま引数に展開される。
 */
export function buildExecutionRecord({
  contextSnapshot,
  contextSha256,
  runId,
  backend,
  backendVersion,
  platform = `${process.platform}-${process.arch}`,
  startedAt,
  endedAt,
  destroyedAt = null,
  outputStatus,
  teardownStatus,
  diskDestroyed = false,
  tokenRevoked = false,
  launchPolicyDigest,
  trustedInputDigest,
  kernelDigest = null,
  rootfsDigest = null,
  supervisorPid = null,
  workerPid = null,
  workerExe = null,
  workerExitEvidence = null,
  providerLifecycle = null,
  prTrust = null,
  executionClass = null,
}) {
  const trustFromSnapshot = contextSnapshot?.trustClassification ?? null;
  const headRefOid = contextSnapshot?.headRefOid ?? '';
  if (
    trustFromSnapshot?.headRefOid &&
    trustFromSnapshot.headRefOid !== headRefOid
  ) {
    throw new Error(
      `stale trustClassification headRefOid (${trustFromSnapshot.headRefOid}) does not match snapshot headRefOid (${headRefOid})`,
    );
  }
  const prNumber = contextSnapshot?.pr ?? contextSnapshot?.number ?? null;
  const resolvedTrust = prTrust ?? trustFromSnapshot?.prTrust ?? 'unknown';
  const resolvedClass =
    executionClass ?? trustFromSnapshot?.executionClass ?? 'hardware-isolated';

  const record = {
    schemaVersion: EXECUTION_RECORD_SCHEMA,
    runId,
    repo: contextSnapshot?.repo ?? '',
    pr: prNumber,
    baseRefOid: contextSnapshot?.baseRefOid ?? '',
    headRefOid,
    contextDigest: contextSha256,
    prTrust: resolvedTrust,
    executionClass: resolvedClass,
    backend,
    backendVersion,
    platform,
    trustedInputDigest,
    launchPolicyDigest,
    startedAt,
    endedAt,
    destroyedAt,
    teardownStatus,
    diskDestroyed: Boolean(diskDestroyed),
    tokenRevoked: Boolean(tokenRevoked),
    outputStatus,
  };
  if (backend === 'firecracker' || backend === 'vfkit') {
    record.kernelDigest = kernelDigest;
    record.rootfsDigest = rootfsDigest;
    if (supervisorPid !== null) record.supervisorPid = supervisorPid;
    record.workerPid = workerPid;
    record.workerExe = workerExe;
    record.workerExitEvidence = workerExitEvidence;
  } else if (backend === 'provider-vm') {
    record.providerLifecycle = providerLifecycle;
  }
  return record;
}

/**
 * Writes `execution-record.json` into launcher-owned storage outside
 * `artifactDir`, enforces live worker absence for local VMMs, validates via
 * `checkExecutionRecord()`, and emits `artifactDir/boundary.json` ONLY on pass.
 *
 * 日本語
 * `execution-record.json` を `artifactDir` の外にあるランチャー所有の領域へ書き込み、ローカル VMM の
 * 場合はワーカーが生存していないことを強制し、`checkExecutionRecord()` で検証して、合格した場合
 * 「だけ」`artifactDir/boundary.json` を出力する。
 * 【補足】なぜ 2 つのディレクトリを分けるか: artifactDir はゲスト（PR のコード）が書いた成果物を
 * 受け取る場所なので信頼できない。証跡はゲストが触れない launcherDir に置き、両者が同じ・入れ子の
 * 場合は拒否する。手順:
 * 1. ワーカーがまだ生きていれば、記録を「running/alive」に書き換えてエラーにする（破棄未完了）。
 * 2. 記録を書き、そのテキストの SHA-256 を計算。
 * 3. scripts/verify-pr-check.mjs の checkExecutionRecord() で自己検証（外部チェッカーと同じロジック）。
 * 4. エラーがあれば古い boundary.json を消して ok:false を返す。
 * 5. 合格なら mode（microvm / vm / container）等を含む boundary.json を書く。
 */
export function writeExecutionRecordAndBoundary({
  record,
  launcherDir,
  artifactDir,
  verifyLivePid = true,
}) {
  const resolvedLauncher = resolve(launcherDir);
  const resolvedArtifact = resolve(artifactDir);
  mkdirSync(resolvedLauncher, { recursive: true, mode: 0o700 });
  mkdirSync(resolvedArtifact, { recursive: true, mode: 0o700 });
  const realLauncher = realpathSync(resolvedLauncher);
  const realArtifact = realpathSync(resolvedArtifact);

  if (
    realLauncher === realArtifact ||
    withinPrefix(realArtifact, realLauncher) ||
    withinPrefix(realLauncher, realArtifact)
  ) {
    return {
      ok: false,
      errors: [
        'launcherDir and artifactDir must not overlap or nest inside each other',
      ],
      executionRecordPath: null,
      executionRecordSha256: null,
      boundaryPath: null,
    };
  }

  const normalized = { ...record };
  const liveErrors = [];
  if (
    verifyLivePid &&
    (normalized.backend === 'firecracker' || normalized.backend === 'vfkit') &&
    Number.isInteger(normalized.workerPid) &&
    normalized.workerPid > 1 &&
    inspectPidState(normalized.workerPid).alive
  ) {
    normalized.workerExitEvidence = 'alive';
    normalized.teardownStatus = 'running';
    liveErrors.push(`worker-still-alive:${normalized.workerPid}`);
  }

  const recordPath = join(realLauncher, 'execution-record.json');
  const recordText = `${JSON.stringify(normalized, null, 2)}\n`;
  try {
    writeAtomicPrivate(recordPath, recordText);
  } catch (error) {
    return {
      ok: false,
      errors: [`execution-record-write-refused:${error.message}`],
      executionRecordPath: null,
      executionRecordSha256: null,
      boundaryPath: null,
    };
  }
  const recordSha256 = createHash('sha256')
    .update(recordText, 'utf8')
    .digest('hex');

  const check = checkExecutionRecord(recordText, {
    expectedHead: normalized.headRefOid || null,
    expectedSha256: recordSha256,
    actualSha256: recordSha256,
    // The record was built host-side from the digest-bound prepare snapshot,
    // so its own coordinates are the trusted anchor for this self-check.
    // この記録はダイジェストで拘束された prepare スナップショットからホスト側で組み立てたものなので、
    // 記録自身の座標（owner/repo/PR 番号）をこの自己検証の信頼できる基準として使う。
    coordinates:
      normalized.repo && Number.isInteger(normalized.pr)
        ? {
            owner: normalized.repo.split('/')[0],
            repo: normalized.repo.split('/').slice(1).join('/'),
            number: normalized.pr,
          }
        : null,
  });
  const errors = [...liveErrors, ...check.errors];
  const boundaryPath = join(realArtifact, 'boundary.json');
  if (errors.length > 0) {
    // Ensure a failed round never leaves a stale boundary declaration behind.
    // 失敗したラウンドに、古い boundary 宣言が残らないようにする。
    try {
      const st = lstatSync(boundaryPath);
      if (st.isFile() && !st.isSymbolicLink())
        rmSync(boundaryPath, { force: true });
    } catch {
      // Absent.
      // 存在しない。
    }
    return {
      ok: false,
      errors,
      executionRecordPath: recordPath,
      executionRecordSha256: recordSha256,
      boundaryPath: null,
    };
  }

  // 【補足】boundary.json の mode: ハードウェア隔離なら provider-vm は 'vm'、ローカル VMM は 'microvm'。
  // それ以外の実行クラスは 'container' とする。executionRecordSha256 で記録本体と結び付ける。
  let mode;
  if (normalized.executionClass === 'hardware-isolated') {
    mode = normalized.backend === 'provider-vm' ? 'vm' : 'microvm';
  } else {
    mode = 'container';
  }
  const boundary = {
    mode,
    backend: normalized.backend,
    executionClass: normalized.executionClass,
    prTrust: normalized.prTrust,
    runId: normalized.runId,
    headRefOid: normalized.headRefOid,
    executionRecordSha256: recordSha256,
    writtenBy: 'verify-pr-vm-lifecycle',
    writtenAfterTeardown: true,
  };
  try {
    writeAtomicPrivate(boundaryPath, `${JSON.stringify(boundary, null, 2)}\n`);
  } catch (error) {
    return {
      ok: false,
      errors: [`boundary-write-refused:${error.message}`],
      executionRecordPath: recordPath,
      executionRecordSha256: recordSha256,
      boundaryPath: null,
    };
  }
  return {
    ok: true,
    errors: [],
    executionRecordPath: recordPath,
    executionRecordSha256: recordSha256,
    boundaryPath,
    boundary,
  };
}

// 【補足】CLI のエントリポイント。戻り値は終了コード（ファイル冒頭の説明どおり 0/1/2）。
// `rest[(i += 1)]` は「インデックスを 1 進めてから、その要素（オプションの値）を読む」短縮記法。
// finalize では、コンテキストファイルの SHA-256 が --context-sha256 と一致することを確認してから使う
// （prepare 時点から内容が改ざんされていないことの保証）。
function main(argv) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }
  const subcommand = argv[0];
  const rest = argv.slice(1);

  if (subcommand === 'reap') {
    let ownership = null;
    let outReport = null;
    const approvedRoots = [];
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === '--ownership') {
        ownership = rest[(i += 1)] ?? null;
      } else if (arg === '--approved-root') {
        const root = rest[(i += 1)] ?? null;
        if (!root) {
          process.stderr.write(
            `verify-pr vm-lifecycle: --approved-root requires a path\n\n${HELP}`,
          );
          return 2;
        }
        approvedRoots.push(root);
      } else if (arg === '--out-report') {
        outReport = rest[(i += 1)] ?? null;
      } else {
        process.stderr.write(
          `verify-pr vm-lifecycle: unknown option ${arg}\n\n${HELP}`,
        );
        return 2;
      }
    }
    if (!ownership || approvedRoots.length === 0) {
      process.stderr.write(
        `verify-pr vm-lifecycle reap: --ownership and at least one --approved-root are required\n\n${HELP}`,
      );
      return 2;
    }
    const report = reapOwnership(ownership, { approvedRoots });
    if (outReport) {
      writeAtomicPrivate(outReport, `${JSON.stringify(report, null, 2)}\n`);
    }
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.status === 'reaped' ? 0 : 1;
  }

  if (subcommand === 'finalize') {
    let contextPath = null;
    let contextSha = null;
    let launcherDir = null;
    let artifactDir = null;
    let metaPath = null;
    let verifyLivePid = true;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === '--context') {
        contextPath = rest[(i += 1)] ?? null;
      } else if (arg === '--context-sha256') {
        contextSha = rest[(i += 1)] ?? null;
      } else if (arg === '--launcher-dir') {
        launcherDir = rest[(i += 1)] ?? null;
      } else if (arg === '--artifact-dir') {
        artifactDir = rest[(i += 1)] ?? null;
      } else if (arg === '--meta') {
        metaPath = rest[(i += 1)] ?? null;
      } else if (arg === '--no-verify-live-pid') {
        verifyLivePid = false;
      } else {
        process.stderr.write(
          `verify-pr vm-lifecycle: unknown option ${arg}\n\n${HELP}`,
        );
        return 2;
      }
    }
    if (
      !contextPath ||
      !contextSha ||
      !SHA256_RE.test(contextSha) ||
      !launcherDir ||
      !artifactDir ||
      !metaPath
    ) {
      process.stderr.write(
        `verify-pr vm-lifecycle finalize: --context, --context-sha256 (64-hex), --launcher-dir, --artifact-dir, and --meta are required\n\n${HELP}`,
      );
      return 2;
    }
    const ctxRead = readSingleLinkRegularFile(contextPath);
    if (ctxRead.error) {
      process.stderr.write(
        `verify-pr vm-lifecycle finalize: context ${contextPath} rejected (${ctxRead.error})\n`,
      );
      return 1;
    }
    const actualCtxSha = createHash('sha256')
      .update(ctxRead.text, 'utf8')
      .digest('hex');
    if (actualCtxSha !== contextSha) {
      process.stderr.write(
        'verify-pr vm-lifecycle finalize: --context bytes do not match --context-sha256\n',
      );
      return 1;
    }
    const metaRead = readSingleLinkRegularFile(metaPath);
    if (metaRead.error) {
      process.stderr.write(
        `verify-pr vm-lifecycle finalize: meta ${metaPath} rejected (${metaRead.error})\n`,
      );
      return 1;
    }
    let contextSnapshot;
    let meta;
    try {
      contextSnapshot = JSON.parse(ctxRead.text);
      meta = JSON.parse(metaRead.text);
    } catch (error) {
      process.stderr.write(
        `verify-pr vm-lifecycle finalize: invalid JSON input: ${error.message}\n`,
      );
      return 1;
    }
    let record;
    try {
      record = buildExecutionRecord({
        contextSnapshot,
        contextSha256: contextSha,
        ...meta,
      });
    } catch (error) {
      process.stderr.write(
        `verify-pr vm-lifecycle finalize: ${error.message}\n`,
      );
      return 1;
    }
    const result = writeExecutionRecordAndBoundary({
      record,
      launcherDir,
      artifactDir,
      verifyLivePid,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  }

  process.stderr.write(
    `verify-pr vm-lifecycle: unknown subcommand ${subcommand}\n\n${HELP}`,
  );
  return 2;
}

// 【補足】直接実行されたときだけ main() を実行する（import された場合は関数を公開するだけ）。
if (isEntryPoint(import.meta.url, process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
