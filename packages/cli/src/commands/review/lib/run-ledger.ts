/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 回のレビュー実行（plan 単位）について、
// (1) どの CLI セッションで実行されたか（セッション台帳 run-sessions.json）と
// (2) 何回 --resume で再開し、head 移動で何回再始動したか（再開マーカー resume.json）
// をプロンプト記録ディレクトリ（prompt-record.ts の promptRecordDir()）に記録・読み取りする。
// 主な利用元: review/fetch-pr.ts（appendRunSession / recordResume / recordRestart / ledgerResumeCount）、
// review/cost-ledger.ts と lib/transcripts.ts（priorSessionEntries で過去試行の実行記録・利用量を参照）、
// lib/resume.ts（RESUME_MAX）、lib/deadline.ts（currentSessionEntry）、review/recover-findings.ts（priorSessionIds）。
// 設計上の要点: 改ざん・一時的 I/O 障害・時刻表現の誤差に対して「既存記録を消さない」「証拠を偽造で増やせない」
// 方向に倒れるよう、読み取り 1 回での判断、ID 文字種の制限、計画 mtime による実行の区切りを徹底している。

// Which CLI sessions this review ran under, written by the thing that ran them.
//
// A review interrupted mid-run and resumed (`--resume`) continues in a NEW CLI
// session: the harness keys its subagent transcripts on `QWEN_CODE_SESSION_ID`,
// so the first attempt's evidence sits in a directory the second attempt's
// environment no longer names. The readers that certify agent work (coverage,
// retirement, the recovery command) need the earlier directory's name — and the
// orchestrator must not be the one to supply it, for the same reason it is never
// given the prompt-record path: a path the model can choose is a path the model
// can point somewhere flattering.
//
// So `fetch-pr` appends its own session id here, read back later from disk. The
// entry is only ever an ADDRESS, never a verdict. For the CERTIFYING readers
// a fabricated id can at most point at a directory inside the harness's own
// `subagents/` tree, where credit still requires the content-shaped pairing
// (verbatim-delivered prompt, opened brief, diff reads) that fabrication
// cannot satisfy. Two consumers sit outside that sentence, deliberately: ids
// also address `chats/<id>.jsonl`, and the COST ledger folds a session's
// usage with no pairing at all — a forged id there can inflate a number the
// review reports about itself, never a verdict it certifies about the code.
// Cost is accounting, not evidence, and the honest claim stops there.
//
// The same file's sibling, `resume.json`, is the resume/restart bookkeeping the
// skill used to hold only in transcript memory: how many times this review has
// resumed, and whether it already restarted once for head movement.
// レビューがどの CLI セッションで動いたかを、実行した側自身が記録する。
// 途中で中断したレビューを --resume すると新しい CLI セッションになる。
// ハーネスはサブエージェントの実行記録を QWEN_CODE_SESSION_ID ごとに置くため、前回の証拠があるディレクトリは新セッションの環境変数からは分からない。
// 網羅性・担当終了・復旧の各処理が以前の場所を知る必要があるが、プロンプト記録のパスと同じく、都合のよい記録をモデルに選ばせないためオーケストレーターには指定させない。
// そこで fetch-pr が自身のセッションIDをここに追記し、後からディスク上の記録を読む。
// 項目が示すのは場所だけで、判定を表さない。
// 担当の仕事を認定する側では、仮にIDが偽でも参照できるのはハーネスの subagents/ 配下だけであり、起動指示がそのまま届いたか、指示書を開いたか、差分を読んだかを実際の内容で照合する必要がある。
// 例外としてIDは chats/<id>.jsonl の場所も示し、費用台帳はこうした照合なしで利用量を合算する。
// 偽IDで膨らみ得るのはレビュー自身について報告する利用量で、コードについての判定ではない。
// 同じ場所にある resume.json には、従来スキルが実行記録内だけで覚えていた再開回数と、head の移動により一度再始動したかを保存する。

import { lstatSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  atomicWriteFileSync,
  sanitizeFilenameComponent,
} from '@qwen-code/qwen-code-core';
import { promptRecordDir, runEpochMs } from './prompt-record.js';

// 【補足】`@qwen-code/qwen-code-core` の atomicWriteFileSync は一時ファイルに書いてから rename する
// アトミック書き込み（途中で落ちても半端なファイルを残さない）。noFollow はシンボリックリンクをたどらない指定。
const SESSIONS_FILE = 'run-sessions.json';
const RESUME_FILE = 'resume.json';

/**
 * Hard cap on resumes of one review. The workflow's own retry loop allows a
 * single retry (MAX_ATTEMPTS=2), so 2 leaves headroom for a manual rerun
 * without permitting an unbounded resume chain on a review that keeps dying.
 */
// 一つのレビューを再開できる回数の上限。
// ワークフロー自身は1回の再試行（MAX_ATTEMPTS=2）を許すため、上限2なら手動のやり直しの余地を残し、繰り返し停止するレビューの再開が無限に連なるのを防げる。
export const RESUME_MAX = 2;

/**
 * Session ids are used to BUILD A PATH under the harness's `subagents/` dir, so
 * the character set is closed: anything that could traverse (`/`, `\`, `..`) or
 * smuggle separators fails the whole entry. Mirrors the shape the harness
 * actually generates (UUIDs) with room for prefixed variants.
 */
// セッションIDはハーネスの subagents/ 配下のパスを作るので、使える文字を限定する。
// 階層を移動し得る文字や区切りを含む項目は全体を拒否する。
// ハーネスが実際に生成する UUID に合わせつつ、接頭辞付きにも対応する。
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * The equivalence key under which two session ids are the SAME session: the
 * path segment they become. Case folds on case-insensitive filesystems,
 * Win32 strips trailing dots, and the harness sanitizes everything outside
 * [A-Za-z0-9_-] to '_' when it creates the directory — so identity
 * comparisons anywhere in this module must fold the same way, or a planted
 * alias reads as a second session with the first one's evidence.
 */
// 二つのIDが同じセッションを指すかは、最終的に得られるパス要素で決める。
// ファイルシステムによっては大小文字が区別されず、Win32 は末尾のピリオドを取り除き、ハーネスもディレクトリ生成時に英数字・下線・ハイフン以外を下線に変える。
// このモジュールのID比較でも同じ変換を使い、別名で同じ証拠が二つのセッションとして扱われないようにする。
function sessionPathKey(id: string): string {
  return sanitizeFilenameComponent(id).toLowerCase();
}

/**
 * How far ahead of NOW an entry may be stamped. Cross-run exclusion is owed
 * to the exact plan-mtime fence, not to this ceiling — a rewrite moves the
 * plan's mtime and the fence drops every earlier entry regardless of its
 * stamp. What the ceiling refuses is a plausibility lie WITHIN a run: a
 * forged future `atMs` would otherwise shift its session's billing window
 * and its position in the attempt ordering, since nothing legitimate ever
 * writes the future.
 */
// 記録の時刻が現在よりどれだけ先まで許容されるか。
// 別の実行を除くのはこの上限でなく、計画の更新時刻を照合する境界である。
// 計画を書き直すと以前の記録は自身の時刻にかかわらず外れる。
// 上限は、正規の書き手が未来を記録しないにもかかわらず、一つの実行内で未来の atMs により利用量を数える時間帯や試行の順序が変わるのを防ぐ。
const FUTURE_SLACK_MS = 2000;

/**
 * How far an entry's recorded plan mtime may sit from the plan's current one
 * and still count as the same plan.
 *
 * Not slack in the epoch-window sense — this is representation noise. A file
 * mtime is nanoseconds on ext4 and APFS, `mtimeMs` is that value in a double,
 * and restoring one through `utimesSync` (which takes seconds as a double)
 * costs a unit in the last place: 1786717283911.999 goes back as
 * 1786717283911.998. `repo-context` performs exactly that round trip on every
 * enrichment that changes the plan, so an EXACT comparison here declares the
 * run's own plan to be a different one and drops every session entry —
 * silently emptying the resume ledger on the filesystems this runs on.
 *
 * A millisecond is orders of magnitude above that noise and orders of
 * magnitude below the real thing this must still separate: a FRESH capture of
 * the same PR rewrites the plan seconds or minutes later, never inside the
 * same millisecond.
 */
// 記録時と現在の計画の更新時刻を同一とみなす差。
// 実行の時間窓に余裕を設ける意味ではなく、時刻表現の丸め誤差を吸収する。
// ext4 と APFS の更新時刻はナノ秒単位だが mtimeMs は倍精度で、さらに秒の倍精度で受け取る utimesSync で戻すと最下位桁がずれる。
// 例では 1786717283911.999 が 1786717283911.998 になる。
// repo-context は計画を更新するたびにこれを行うため、厳密な一致を要求すると同じ計画を別実行と誤認し、再開台帳が空になる。
// 1ミリ秒はこの誤差より十分大きく、同じPRの新規取得が数秒～数分後に計画を書き直す間隔より十分小さい。
const PLAN_MTIME_TOLERANCE_MS = 1;

/**
 * The plan mtime an entry was written against — the EXACT fresh-run boundary.
 *
 * The epoch window alone is inexact by its own slack: a previous run that
 * appended within the slack of this run's plan write survives it, and one of
 * its late transcripts would then be credited here. An entry carries the
 * mtime it saw, and a reader keeps only entries that saw THIS plan — which a
 * fresh run necessarily rewrote and a resumed run deliberately did not.
 * Entries without the field never exist in the wild — it shipped in the same
 * change as the ledger itself — so there is no fallback: an entry that cannot
 * say which plan it saw is dropped. (An earlier revision degraded to the
 * window instead; the fallback was removed as unsound and this paragraph
 * outlived it by one round.)
 *
 * Compared within `PLAN_MTIME_TOLERANCE_MS`, not exactly: the mtime survives a
 * `utimesSync` round trip on every content-changing enrichment, and that round
 * trip costs a unit in the last place. See that constant.
 */
// 各項目が書かれた際の計画の更新時刻。
// 新規実行と再開を分ける基準である。
// 時刻の範囲だけではその許容幅内に記録された前回の項目が残り、そこから遅れて届いた実行記録を今回に付けてしまう。
// 新規実行では計画を書き直し、再開時には書き直さないため、各項目がこの計画の更新時刻を見ていたかで区別する。
// 更新時刻の項目は台帳と同時に導入され、欠けた旧版は実際に存在しないので、どの計画だったか分からなければ除く。
// 以前あった時間窓への代替は不正確なので除去し、説明だけが1ラウンド長く残っていた。
// 内容を補足するたびに utimesSync で時刻を復元すると最下位桁がずれるため、比較には定数 PLAN_MTIME_TOLERANCE_MS の許容差を用いる。
// 【注意: 実装との差異】この JSDoc は直後の宣言（ledgerIoForTests）の説明ではなく、
// SessionEntry.planMtimeMs フィールドと parseSessions() 内の計画 mtime 照合を説明している（宣言から離れた位置に残っている）。
/**
 * The one indirection the fault-injection probes need. `node:fs` arrives as
 * a sealed ESM namespace under the test runner, so a transient EMFILE/EPERM
 * — the fault class the single-read design exists to survive — cannot be
 * injected by mocking the module. Same idea as `contained-read`'s injectable
 * read seam; production code never reassigns these.
 */
// 障害注入テストに必要な唯一の間接呼び出し。
// テスト環境の node:fs は封印された ESM 名前空間で、一度の読み取りにまとめることで耐えるべき一時的な EMFILE や EPERM をモジュールのモックで注入できない。
// contained-read の読み取りを差し替えられる箇所と同じ考え方で、本番コードは再代入しない。
export const ledgerIoForTests = { readFileSync, statSync };

// 【補足】計画ファイルの更新時刻（ミリ秒、小数を含む）。stat に失敗したら null。
// この値が「同じ実行かどうか」の境界として各項目に記録される。
function planMtimeMs(planPath: string): number | null {
  try {
    return ledgerIoForTests.statSync(planPath).mtimeMs;
  } catch {
    return null;
  }
}

/** Entries stamped past this are not this run's; nothing writes the future. */
// この上限より未来の項目は今回の実行に属さない。
// 正規の書き手は未来の時刻を書かない。
function runCeilingMs(nowMs: number = Date.now()): number {
  return nowMs + FUTURE_SLACK_MS;
}

interface SessionEntry {
  sessionId: string;
  atMs: number;
  /** The plan mtime this entry was written against. Required on read. */
  // この項目の記録時に参照した計画の更新時刻。
  // 読み取り時は必須。
  planMtimeMs?: number;
}

/** Where the session ledger lives — derived from the plan path, never passed. */
// セッション台帳の場所。
// 外から受け取らず、計画のパスから導く。
export function runSessionsPath(planPath: string): string {
  return join(promptRecordDir(planPath), SESSIONS_FILE);
}

/**
 * Read one ledger file, refusing anything that is not a regular file.
 *
 * The write side is hardened with `noFollow`; the read side must match, or a
 * planted symlink redirects the read and a planted FIFO blocks it forever —
 * a hang, not an error, in a command a review is waiting on.
 */
// 台帳ファイルを一つ読み、通常ファイル以外は拒否する。
// 書き込み側の noFollow と読み取り側の条件をそろえる。
// リンクで読み先が変わったり FIFO でいつまでも待ち続けたりすると、レビューが待機するコマンドはエラーを返すことさえできない。
// 【注意: 実装との差異】この JSDoc は直後の定数ではなく、下の readLedgerFile() / ledgerOccupant() の説明。
// 【補足】MAX_LEDGER_BYTES は台帳ファイルの最大サイズ（256KB）、MAX_LEDGER_ENTRIES は読み取り時に返す最大項目数。
const MAX_LEDGER_BYTES = 256 * 1024;
const MAX_LEDGER_ENTRIES = 64;

/**
 * What occupies a ledger path, classified in ONE pass so a writer can make
 * its whole decision from a single read. The clobber guard used to ask two
 * separate questions ("did the read fail?" then "is a regular file there?"),
 * and a transient fault that cleared between them defeated the guard: the
 * first read failed, the second succeeded, and the append rewrote the whole
 * file from the empty fallback — erasing every recorded session.
 *
 * - `ok`      — a bounded regular file whose bytes are in hand.
 * - `absent`  — nothing there; an empty ledger is the ordinary first-write
 *               state.
 * - `plant`   — an occupant that CANNOT be legitimate state: a symlink or
 *               FIFO (this module never writes one), a directory (ditto —
 *               and the noFollow rename would fail EISDIR on it forever,
 *               silently killing every future append), or a regular file
 *               over `MAX_LEDGER_BYTES` (a legitimate ledger is ≤64 capped
 *               entries, a few KB; refusing to touch an oversize plant
 *               would freeze the ledger for the life of the plan). Writers
 *               heal these; readers see no entries.
 * - `refused` — a present, plausible regular file whose read failed
 *               (EMFILE, an AV scanner's EPERM). It holds every previously
 *               recorded entry, so writers must preserve it: skipping one
 *               append loses one entry, a rewrite loses them all.
 */
// 台帳のパスを一度の読み取りで分類し、その結果だけで書き手が判断できるようにする。
// 以前は読み取り失敗の有無と通常ファイルの存在を別々に調べ、一時障害が途中で解消すると空の代替値から全体を書き直し、過去のセッションを消していた。
// ok はサイズ上限内の通常ファイルで内容を取得済み、absent は何もなく初回の空台帳に相当する。
// plant はこのモジュールが書かないリンク・FIFO・ディレクトリ、または MAX_LEDGER_BYTES を超える通常ファイル。
// 正常な台帳は最大64項目で数KBである。
// ディレクトリへの noFollow の rename は毎回 EISDIR になり、過大なファイルを残しても計画の間ずっと記録不能になるので、書き手が修復し、読み手には空として見える。
// refused は正常な形式・大きさの通常ファイルが存在するが、EMFILE やウイルス対策ソフトによる EPERM などで読めなかった状態。
// 以前の全項目を含み得るので保存し、全体を書き直さず今回の追記1件だけを見送る。
// 【補足】判別可能なユニオン型（discriminated union）。`kind` の値で分岐すると、TypeScript が
// 各分岐で使えるプロパティ（ok なら text、plant なら shape）を自動で絞り込む（Java の sealed interface + record に近い）。
type LedgerOccupant =
  | { kind: 'ok'; text: string }
  | { kind: 'absent' }
  | { kind: 'plant'; shape: 'directory' | 'special' | 'oversize' }
  | { kind: 'refused' };

function ledgerOccupant(path: string): LedgerOccupant {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return { kind: 'absent' };
  }
  if (st.isDirectory()) return { kind: 'plant', shape: 'directory' };
  // A symlink would redirect the read and a FIFO would block it forever — a
  // hang, not an error, in a command a review waits on.
  // リンクは読み先を変え、FIFO はいつまでも読み取りを待たせる。
  // レビューが待っているコマンドはエラー終了せずに止まる。
  if (!st.isFile()) return { kind: 'plant', shape: 'special' };
  // Bounded before the read: these files are bookkeeping (a handful of
  // small entries), and a planted multi-gigabyte one would otherwise stall
  // or exhaust every command that touches them.
  // 読み取り前にサイズを制限する。
  // 少数の小さな項目を記録するだけのファイルなので、数GBのファイルで参照するすべてのコマンドが停止したり資源を使い尽くしたりしないようにする。
  if (st.size > MAX_LEDGER_BYTES) return { kind: 'plant', shape: 'oversize' };
  try {
    return { kind: 'ok', text: ledgerIoForTests.readFileSync(path, 'utf8') };
  } catch {
    return { kind: 'refused' };
  }
}

/**
 * Clear a planted occupant so the atomic write can land. The noFollow
 * rename already replaces a symlink, FIFO or regular file; only a DIRECTORY
 * survives it (EISDIR on every attempt), so only a directory needs removing.
 */
// 通常と異なる占有物を取り除き、アトミックな書き込みを可能にする。
// シンボリックリンク・FIFO・通常ファイルは noFollow の rename で上書きできるため、毎回 EISDIR となって残るディレクトリだけを明示的に除く。
function healPlant(path: string, occ: LedgerOccupant): void {
  if (occ.kind === 'plant' && occ.shape === 'directory') {
    rmSync(path, { recursive: true, force: true });
  }
}

// 【補足】読み取り専用の経路: 正常に読めたときだけテキストを返し、それ以外（不在・不審な占有物・読み取り失敗）は null。
function readLedgerFile(path: string): string | null {
  const occ = ledgerOccupant(path);
  return occ.kind === 'ok' ? occ.text : null;
}

/**
 * This run's session entries, oldest first. Unreadable or malformed → empty:
 * the failure direction is "earlier evidence invisible", which coverage answers
 * by requiring the work again — never the reverse.
 */
// この実行のセッションを古い順に返す。
// 読めないか形式が不正なら空にする。
// この場合、以前の証拠が見えないため網羅性検査が同じ作業を再度求める方向にだけ失敗する。
function readSessions(planPath: string): SessionEntry[] {
  return parseSessions(
    readLedgerFile(runSessionsPath(planPath)),
    planPath,
    planMtimeMs(planPath),
  );
}

/**
 * Parse and fence ledger text that has already been read. The plan mtime is
 * an ARGUMENT, not a fresh stat: the writers pass the same value they stamp
 * into the new entry, so a transient stat fault cannot make the fence drop
 * every existing entry while the writer's own stat succeeds — which would
 * hand the append an empty list to rewrite the intact file from.
 */
// 読み取り済みの台帳テキストを解析し、今回の計画に属するものに絞る。
// 計画の更新時刻は再度 stat せず引数で受け取る。
// 新規項目に付けるのと同じ値を検査にも使えば、検査側だけの一時的な stat の失敗で既存全項目が消え、書き手が空リストから正常なファイルを書き直す事態を避けられる。
function parseSessions(
  raw: string | null,
  planPath: string,
  planMtime: number | null,
): SessionEntry[] {
  try {
    if (raw === null) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const epoch = runEpochMs(planPath);
    const ceiling = runCeilingMs();
    // Validate FIRST, cap the survivors: sliced raw, 64 malformed entries at
    // the front consume the whole cap and hide every real one behind them —
    // `sessionEntryCount` then reads 0 and the resume cap resets, which is
    // the attack the count exists to survive. Validation cost is bounded by
    // MAX_LEDGER_BYTES (the file cannot hold enough entries to matter); the
    // cap's own job — bounding the directory reads CONSUMERS pay per entry —
    // is done by capping what is returned, and that stands either way.
    //
    // 日本語
    // 先に検証し、通過したものに上限を適用する。生の配列を先に切り詰めると、先頭に置かれた
    // 64 件の不正な項目が上限を使い切って本物の項目をすべて隠してしまう。すると
    // `sessionEntryCount` が 0 を返して再開上限がリセットされる。これこそ件数で防ぎたい攻撃である。
    // 検証のコストは MAX_LEDGER_BYTES で抑えられる（問題になるほどの項目数はファイルに入らない）。
    // 上限本来の役割、すなわち利用側が項目ごとに行うディレクトリ読み取りの量を抑えることは、
    // 返す件数を制限することで達成され、どちらの順序でも成り立つ。
    // 【補足】以下の filter の条件: オブジェクトであること、ID の文字種、atMs が実行開始（epoch）以降かつ
    // 未来の上限（ceiling）以下、計画 mtime が許容差内で一致すること。`(e): e is SessionEntry` は型ガードで、
    // 通過した要素の配列を SessionEntry[] として扱えるようにする。
    const kept = parsed.filter(
      (e): e is SessionEntry =>
        typeof e === 'object' &&
        e !== null &&
        typeof (e as SessionEntry).sessionId === 'string' &&
        SESSION_ID_RE.test((e as SessionEntry).sessionId) &&
        typeof (e as SessionEntry).atMs === 'number' &&
        (e as SessionEntry).atMs >= epoch &&
        (e as SessionEntry).atMs <= ceiling &&
        // The exact boundary, with no fallback: an entry written against a
        // DIFFERENT plan belongs to a different run, whatever the window
        // says, and an entry that cannot say which plan it saw cannot be
        // placed at all. The window alone is inexact by construction — a
        // previous run that appended within its slack survives it — and the
        // field ships in the same change as the ledger itself, so there are
        // no older files to be lenient toward.
        // 代替手段を設けず計画との対応を厳密に調べる。
        // 別計画を見て書いた項目は時間窓内にあっても別実行のものであり、どの計画を見たか不明なら割り当てようがない。
        // 時間窓には前回の記録が許容幅内に残る曖昧さがあり、この項目は台帳と同時に登場したので旧形式に配慮する必要もない。
        typeof (e as SessionEntry).planMtimeMs === 'number' &&
        planMtime !== null &&
        Math.abs((e as SessionEntry).planMtimeMs! - planMtime) <=
          PLAN_MTIME_TOLERANCE_MS,
    );
    // Order matters, and each step has a payload it defeats: SORT first
    // (earliest wins, not file order), DEDUP second (a flood of valid
    // duplicates collapses to one before any cap can be consumed), CAP last
    // over the distinct survivors — capped in file order before dedup, 64
    // planted duplicates evicted every genuine entry and the next append
    // laundered the plant permanently.
    //
    // 日本語
    // 順序に意味があり、各段階がそれぞれ特定の攻撃を防ぐ。まずソート（ファイル順ではなく最も早いものを優先）、
    // 次に重複除去（大量の正当な形の重複が上限を消費する前に 1 件にまとめる）、最後に重複のない残りへ上限を適用する。
    // 以前は重複除去の前にファイル順で上限を適用していたため、仕込まれた 64 件の重複が本物の項目をすべて追い出し、
    // 次の追記でその状態が恒久的に書き込まれていた。
    // 【補足】`capped` はここでは kept をそのまま受けるだけで、実際の上限適用は下の `.slice(-MAX_LEDGER_ENTRIES)`。
    const capped = kept;
    // Deduplicate on READ, not only on append: the file lives in a directory
    // the orchestrator can reach, and a hand-written duplicate would make a
    // consumer that iterates entries (the cost ledger) bill one session
    // twice. EARLIEST occurrence wins — sorted by time first, because "first
    // in file order" hands a hand-written out-of-order duplicate the
    // session's identity, and its later atMs then erases the window between
    // the real start and itself from every consumer's billing.
    //
    // The equivalence key is the SANITIZED, lowercased id: these ids become
    // path segments, and two ids are the same session exactly when they
    // reach the same directory — case-insensitive filesystems fold case,
    // Win32 strips trailing dots, and the harness's own sanitizer maps
    // everything outside [A-Za-z0-9_-] to '_'. Folding on the raw id left
    // every one of those aliases open as a second identity.
    // 追記時だけでなく読み取り時にも重複を除く。
    // 台帳はオーケストレーターが触れられる場所にあり、手で加えた重複を利用量台帳などが順に読むと、同じセッションを二重計上してしまう。
    // ファイルの並びではなく時刻順にして最も早い記録を採る。
    // 後の atMs を持つ行が先に書かれても、本来の開始時刻との間の利用分が各集計から消えないようにする。
    // 等価性には、小文字化し、パス用に正規化したIDを使う。
    // 大小文字を区別しないファイルシステム、末尾のピリオドを取り除く Win32、英数字・下線・ハイフン以外を下線にするハーネスの規則のどれでも、同じディレクトリに着くIDは同じセッションである。
    // 元の文字列だけで比べると別名がそれぞれ別セッションになっていた。
    const seen = new Set<string>();
    return (
      capped
        .slice()
        .sort((x, y) => x.atMs - y.atMs)
        .filter((e) => {
          const k = sessionPathKey(e.sessionId);
          return seen.has(k) ? false : (seen.add(k), true);
        })
        // Keep the NEWEST end. Keeping the oldest handed a flood of distinct
        // BACKDATED plants the whole cap: they sorted ahead of the genuine
        // entries, the truncation evicted the genuine newest end — the running
        // session's own entry included — and the next append rewrote the file
        // from the filtered list, laundering the eviction permanently. A
        // backdated flood now truncates itself.
        // 新しい側を残す。古い側を残していたときは、日付をさかのぼらせた別個の項目を大量に仕込むと、
        // それらが本物の項目より前に並んで上限を占有し、切り詰めで本物の新しい項目（実行中セッション自身の項目を含む）が
        // 追い出されていた。さらに次の追記がこの絞り込み後の一覧からファイルを書き直し、追い出しが恒久化していた。
        // 今は日付をさかのぼらせた大量の項目は自分自身が切り捨てられる。
        // 【補足】`slice(-N)` は配列の末尾 N 件を返す（負のインデックスは末尾からの位置）。
        .slice(-MAX_LEDGER_ENTRIES)
    );
  } catch {
    return [];
  }
}

/**
 * Record the current session against this plan. Id comes from the environment
 * the CLI itself exported, never from an argument. Write errors are swallowed
 * for the same reason `stampRound` swallows them — a read-only tmp dir must
 * not stop a review being built; it only costs a later resume its evidence.
 */
// この計画に現在のセッションを記録する。
// ID は引数から取らず CLI 自身が設定した環境変数から得る。
// stampRound と同じく書き込みエラーを外へ返さない。
// 読み取り専用の一時ディレクトリでもレビューを生成でき、後で再開した際に証拠の場所が分からなくなるだけである。
// 【補足】呼び出し元: review/fetch-pr.ts（新規取得時と --resume 成功時）。
// 手順: 1) 環境変数のセッション ID を検証 2) 計画 mtime を取得 3) 台帳を 1 回だけ読んで分類
// 4) 既に同じセッションがあれば何もしない 5) 不審なディレクトリを除去して新項目を追加しアトミックに書き戻す。
// 【補足】`env['QWEN_CODE_SESSION_ID']?.trim()` の `?.` はオプショナルチェーン。値が undefined なら
// trim() を呼ばずに undefined を返す（Java の Optional.map に近い）。
export function appendRunSession(
  planPath: string,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): void {
  try {
    const id = env['QWEN_CODE_SESSION_ID']?.trim();
    if (!id || !SESSION_ID_RE.test(id)) return;
    const mtime = planMtimeMs(planPath);
    // No plan mtime, no entry. `readSessions` hard-requires the field — an
    // entry that cannot say which plan it saw is dropped on every read, and
    // the next append rewrites the file from the filtered list, so a
    // field-less entry is not a degraded record but a GUARANTEED-dead write
    // that silently loses the id. Refusing up front is honest and identical
    // in effect, minus the false success.
    // 計画の更新時刻なしでは項目を作らない。
    // readSessions はこの項目を必須とするため、記録しても毎回の読み取りで除かれ、次の追記が一覧を書き直す際にIDも消える。
    // 劣化して使える記録ではなく、確実に失われる書き込みなので、最初から拒否して成功と誤認させない。
    if (mtime === null) return;
    const path = runSessionsPath(planPath);
    // ONE read decides everything below. This append rewrites the whole file
    // from what it read, so a ledger that EXISTS but could not be read must
    // refuse the append: proceeding on a transient fault (EMFILE, an AV
    // scanner's EPERM) would clobber every previously recorded entry —
    // erasing attempt 1's address exactly when a resume needs it. Skipping
    // the append loses one entry; the clobber loses them all. Deciding from
    // a SECOND read opened a race: a fault clearing between the two reads
    // made the guard see a healthy file while `entries` held the empty
    // fallback.
    // これ以降の判断には1回の読み取りを使う。
    // 追記は読んだ内容から全体を書き直すので、存在するが一時的な EMFILE やスキャナーによる EPERM で読めなかった台帳への追記は見送る。
    // さもないと再開で必要な最初の試行の場所を含む全記録を消してしまう。
    // 追記を省く損失は1件だけ。
    // 別の読み取りで判断すると、障害がその間に消え、entries は空の代替値なのに上書き防止側だけが正常なファイルを見る競合が起きていた。
    const occ = ledgerOccupant(path);
    if (occ.kind === 'refused') return;
    const entries = parseSessions(
      occ.kind === 'ok' ? occ.text : null,
      planPath,
      mtime,
    );
    // Same equivalence as the read side: a pre-planted case- or alias-variant
    // otherwise passes this check, and first-write-wins hands it the
    // session's identity.
    // 読み取り側と同じ規則で等価性を判定する。
    // さもないと大小文字や別名の異なる既存の記録が検査を通り、先に書いた方が優先されるため本来のセッションの識別を取ってしまう。
    if (entries.some((e) => sessionPathKey(e.sessionId) === sessionPathKey(id)))
      return;
    healPlant(path, occ);
    entries.push({ sessionId: id, atMs: nowMs, planMtimeMs: mtime });
    const dir = promptRecordDir(planPath);
    mkdirSync(dir, { recursive: true });
    atomicWriteFileSync(path, JSON.stringify(entries), {
      noFollow: true,
    });
  } catch {
    // Bookkeeping only; the review itself must not fail on it.
    // 記帳だけの処理。
    // この失敗でレビュー本体を失敗させない。
  }
}

// 【補足】本番コードからの呼び出しは現状なく、run-ledger.test.ts 等の単体テストと fetch-pr.test.ts のモックで参照されるのみ（fetch-pr.ts の再開上限判定は ledgerResumeCount を使う）。
/**
 * How many sessions this run's ledger records — a COUNT, ungated.
 *
 * The authorization gate on `priorSessionEntries` protects EVIDENCE: it stops
 * a session that was never granted a resume from reading another attempt's
 * transcripts. A count is not evidence. It says how many times this review has
 * been picked up, which is exactly what a cap needs and reveals nothing about
 * what any attempt did.
 *
 * The distinction matters because the cap read both terms through the gate,
 * and the gate cannot be satisfied at ruling time: a session is recorded as an
 * authorized resume only AFTER its ruling passes, so the ledger term was
 * structurally zero for every ruling. Deleting `resume.json` then reset the
 * cap that the ledger was supposed to backstop — the one attack the two-counter
 * design existed to defeat.
 *
 * 日本語
 * この実行の台帳に記録されたセッション数。参照許可の検査（ゲート）を通さない「件数」。
 *
 * `priorSessionEntries` の許可ゲートが守るのは証拠である。再開を許可されていないセッションが
 * 他の試行の実行記録を読むのを防ぐ。件数は証拠ではない。このレビューが何回引き継がれたかを示すだけで、
 * まさに上限判定に必要な情報であり、各試行が何をしたかは何も明かさない。
 *
 * この区別が重要なのは、以前は上限判定が両方の項をゲート経由で読んでいたが、判定の時点ではゲートを満たせないため。
 * セッションが許可された再開として記録されるのは判定に合格した「後」なので、台帳側の項は構造的に常に 0 だった。
 * そのため `resume.json` を削除すると、台帳が補完するはずだった上限がリセットされた。
 * 2 つのカウンターを持つ設計が防ぐべき唯一の攻撃がまさにこれだった。
 */
export function sessionEntryCount(
  planPath: string,
  opts: {
    /**
     * Exclude the session this id names (folded on the path key). The resume
     * cap counts OTHER attempts: a same-session retry of the last permitted
     * resume is that same resume, and counting the session's own entry in
     * either term refuses the retry — whose fresh fall-through then destroys
     * the very state being resumed.
     */
    // 指定IDのセッションを、パス用に正規化したキーで除外する。
    // 再開上限は他の試行を数える。
    // 許された最後の再開を同一セッションで再試行しても同じ再開であり、どちらかの項で自身を数えると再試行が拒否され、新規開始に回って再開したかった状態を失ってしまう。
    excludeSessionId?: string;
  } = {},
): number {
  const entries = readSessions(planPath);
  if (opts.excludeSessionId === undefined) return entries.length;
  const key = sessionPathKey(opts.excludeSessionId);
  return entries.filter((e) => sessionPathKey(e.sessionId) !== key).length;
}

/**
 * How many RESUMES this run's ledger records — the entries PAST the first.
 * The ledger's first entry is the original run's own session, which is not
 * a resume. `excludeSessionId` removes the resuming session's own entry
 * from that remainder — and when the resuming session IS the original, the
 * exclusion has already removed the first entry, so the original must not
 * be subtracted AGAIN: the double subtraction undercounted the cap by one
 * and admitted a resume past the cap through the exact backstop path
 * (deleted marker, original session resuming) this term exists to hold.
 */
// この実行の台帳にある再開回数、つまり最初の実行より後の項目数。
// 最初の項目は元のセッションで、再開ではない。
// excludeSessionId で再開中のセッション自身を残りから除く。
// 元のセッション自身が再開した場合はすでに最初の項目が除かれたことになるので、もう一度1を引かない。
// 二重に引くと上限が1回分ずれ、マーカーが消えて元のセッションが再開するという、この補完の項が守るべき場合に上限超過を許してしまう。
// 【補足】呼び出し元: review/fetch-pr.ts の --resume 処理（resume.json の件数と併せて RESUME_MAX と比較し、
// マーカー削除による上限回避を防ぐ補完の項として使う）。
export function ledgerResumeCount(
  planPath: string,
  opts: { excludeSessionId?: string } = {},
): number {
  const past = readSessions(planPath).slice(1);
  if (opts.excludeSessionId === undefined) return past.length;
  const key = sessionPathKey(opts.excludeSessionId);
  return past.filter((e) => sessionPathKey(e.sessionId) !== key).length;
}

/**
 * Session ids of EARLIER attempts of this same run — the current session
 * excluded, order preserved, deduplicated by the ledger's own append guard.
 * These are addresses for `subagents/<id>` lookups, nothing more.
 */
// 同じ実行の過去の試行のセッションID。
// 現在のセッションを除き、順序を保ち、台帳の追記時の検査で重複を除く。
// subagents/<id> の参照先を表すだけである。
// 【補足】呼び出し元: review/recover-findings.ts（過去試行のサブエージェント記録から指摘を復旧する）。
export function priorSessionIds(
  planPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return priorSessionEntries(planPath, env).map((e) => e.sessionId);
}

/**
 * This session's own ledger entry, if it wrote one.
 *
 * Needed for the cost floor: a review that starts inside an EXISTING CLI
 * session must not bill that session's earlier, unrelated turns, and the
 * plan floor alone cannot tell them apart. No authorization gate here — a
 * session reading its own entry is not reading anyone else's evidence.
 */
// 現在のセッションが自身の台帳項目を書いていればそれを返す。
// 利用量の集計開始点に必要で、すでに使われていた CLI セッション内でレビューを始めた場合に、それ以前の無関係なやり取りを請求に含めない。
// 計画の開始時刻だけでは区別できない。
// 自身の項目は他の試行の証拠ではないので、ここには参照許可の検査を設けない。
// 【補足】呼び出し元: review/cost-ledger.ts（利用量集計の開始点）、lib/deadline.ts、review/fetch-pr.ts。
export function currentSessionEntry(
  planPath: string,
  env: NodeJS.ProcessEnv = process.env,
): { sessionId: string; atMs: number } | null {
  const raw = env['QWEN_CODE_SESSION_ID']?.trim();
  if (!raw) return null;
  const current = sessionPathKey(raw);
  return (
    readSessions(planPath).find(
      (e) => sessionPathKey(e.sessionId) === current,
    ) ?? null
  );
}

/**
 * Did the CURRENT session actually earn the right to read prior evidence?
 *
 * The ledger is an address book; it does not say a resume was authorized.
 * Without this gate any session that points at an old plan unions the
 * ledgered attempts' transcripts and inherits their coverage — after head
 * drift, stale evidence could certify code nobody reviewed. `fetch-pr
 * --resume` records the resume only after every probe passed (worktree at
 * the fetched SHA and clean, diff bytes unchanged, live head unmoved), so
 * the marker naming this session IS that proof, written by the CLI.
 */
// 現在のセッションが過去の証拠を読める条件を実際に満たしたかを確かめる。
// 台帳は住所録で、再開の許可を証明しない。
// この検査なしでは、古い計画を指定しただけで前の試行の記録と網羅性を引き継ぎ、head が変わった後の未確認のコードまで確認済みと扱い得る。
// fetch-pr --resume は、作業ツリーが取得済み SHA を指しクリーンであること、差分のバイトが同じこと、現在の head が動いていないことを確かめてから再開を記録する。
// CLI がこのセッション名で書いたマーカーがその証明になる。
function resumeAuthorized(
  planPath: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env['QWEN_CODE_SESSION_ID']?.trim();
  if (!raw) return false;
  const current = sessionPathKey(raw);
  return readResumeMarker(planPath).resumes.some(
    (r) => sessionPathKey(r.sessionId) === current,
  );
}

/**
 * The same prior sessions, with the timestamps that bound them.
 *
 * `endsAtMs` is the NEXT ledger entry's `atMs` — the moment the following
 * attempt started, which is the only end boundary this run records. The cost
 * ledger clamps a prior session's chat usage to it: an interrupted session
 * whose CLI kept being used for unrelated turns afterwards would otherwise
 * bill that activity as review cost, the mirror of the omission the ledger
 * exists to prevent. `null` only when this session has no ledger entry of
 * its own to close the last prior's window with — in the normal flow
 * `fetch-pr` appends unconditionally, so the newest prior is clamped to
 * THIS session's start.
 */
// 同じ過去セッションと、各試行を区切る時刻を返す。
// endsAtMs は次の台帳項目の atMs、つまり次の試行の開始時刻で、この実行に記録する唯一の終了境界である。
// 利用量台帳は以前のチャットの利用をそこまでに絞る。
// 中断後の CLI でレビューに無関係な会話を続けても、その分までレビュー費用に上乗せしない。
// 現セッションが台帳に自身の項目を持たず、直前の試行の時間枠を閉じられないときだけ null。
// 通常 fetch-pr は無条件に追記するため、直前の試行は現在のセッションの開始時刻で区切る。
// 【補足】呼び出し元: review/cost-ledger.ts（過去試行の利用量を endsAtMs までに制限して合算）、
// lib/transcripts.ts（過去試行のサブエージェント記録を証拠として読む）。
// 例: 台帳が [A(t=1), B(t=5), C(t=9)] で現セッションが C なら [A: 1〜5, B: 5〜9] を返す。
// 現セッションが B なら [A: 1〜5] のみ（C は「後」なので過去に含めない）。
export function priorSessionEntries(
  planPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Array<{ sessionId: string; atMs: number; endsAtMs: number | null }> {
  // Case-insensitive for the same reason the dedup is: a case-variant of the
  // CURRENT session id resolves to the current session's own directory, so
  // reading it as a prior session double-reads every record this run wrote —
  // minting `recoveredAgents` and a resumed disclosure on a run that never
  // resumed, and folding the current chat into the prior totals.
  // 重複除去と同じ理由で大小文字を区別しない。
  // 現在のセッションIDの大小文字だけ違う値は同じディレクトリを参照するため、過去セッションとして読むと今回の全記録を二度読み、再開していないのに recoveredAgents と再開済みの表示が生じ、現チャットの利用量まで過去分に加わってしまう。
  if (!resumeAuthorized(planPath, env)) return [];
  const current0 = env['QWEN_CODE_SESSION_ID']?.trim();
  const current = current0 ? sessionPathKey(current0) : undefined;
  // Sort by time, not file order: `endsAtMs` is a COST CLAMP, and an
  // out-of-order (hand-written) ledger or a backwards wall-clock step
  // between attempts would otherwise invert it — a null or negative window
  // silently unbounds or empties a prior session's bill.
  // ファイル順でなく時刻順にソートする。
  // endsAtMs は費用の集計境界であり、手動で順序が前後した台帳や試行間で時計が戻った場合にも時間窓を逆転させない。
  // 終了が null や負の長さだと、以前の請求範囲の制限が黙って消えたり空になったりする。
  const all = [...readSessions(planPath)].sort((a, b) => a.atMs - b.atMs);
  // PRIOR means "started before this session", not "is not this session".
  // A twice-resumed run read as the MIDDLE attempt otherwise receives its
  // own successor as a prior with `endsAtMs: null` — the successor's whole
  // activity, unrelated later turns included, folds into this attempt's
  // bill unclamped, and its stamped records enter the evidence pool with no
  // upper window. Only the prefix strictly before this session's own entry
  // is prior; its last window closes at THIS session's start.
  // 過去とは現セッションより前に開始したものを指す。
  // 他のすべてのセッションを含めると、2回再開した実行を中間の試行として読んだとき、後続セッションが endsAtMs: null の過去分として渡る。
  // するとその後の無関係な活動まで上限なしに費用に入り、時刻付きの記録も上限なしに証拠へ加わる。
  // 現セッション自身の項目の直前までだけを過去とし、最後の時間枠は現在の開始時刻で閉じる。
  const ownIdx =
    current === undefined
      ? -1
      : all.findIndex((e) => sessionPathKey(e.sessionId) === current);
  const prefix = ownIdx >= 0 ? all.slice(0, ownIdx) : all;
  const ownAtMs = ownIdx >= 0 ? all[ownIdx].atMs : null;
  return prefix
    .map((e, i) => ({
      sessionId: e.sessionId,
      atMs: e.atMs,
      endsAtMs: i + 1 < prefix.length ? prefix[i + 1].atMs : ownAtMs,
    }))
    .filter((e) => sessionPathKey(e.sessionId) !== current);
}

/** Resume/restart bookkeeping for one review run. */
// 一回のレビューの再開と再始動を記録する。
// 【補足】`schemaVersion: 1` はリテラル型で、値 1 しか許さない（Java の定数と違い、型として固定する）。
export interface ResumeMarker {
  schemaVersion: 1;
  /** Each successful `--resume` continuation, in order. */
  // 成功した --resume による継続を順番に記録する。
  resumes: Array<{ sessionId: string; atMs: number; planMtimeMs?: number }>;
  /** Each restart-for-head-movement, in order. The skill's cap is one. */
  // head が移動したことによる再始動を順番に記録する。
  // スキルで許されるのは1回。
  restarts: Array<{ atMs: number; reason: string; planMtimeMs?: number }>;
}

// A fresh object every time: callers mutate the arrays (`recordResume`
// pushes into them), so a shared constant would accumulate history across
// reads.
// 毎回新しいオブジェクトを返す。
// recordResume が配列に push するなど呼び出し側で変更するため、定数を共有すると以前の読み取りの履歴が蓄積する。
const emptyMarker = (): ResumeMarker => ({
  schemaVersion: 1,
  resumes: [],
  restarts: [],
});

/** Where the resume marker lives — derived from the plan path, never passed. */
// 再開マーカーの保存場所。
// 外からは受け取らず計画のパスから導く。
export function resumeMarkerPath(planPath: string): string {
  return join(promptRecordDir(planPath), RESUME_FILE);
}

/**
 * The marker, epoch-fenced like the session ledger: entries from a previous
 * review of the same PR are dropped, so a fresh run always starts at zero
 * resumes and zero restarts. Malformed → the empty marker (fail toward "no
 * history", which the caps then treat most permissively — the hard bound on
 * abuse is the session ledger's entry count and the workflow's MAX_ATTEMPTS).
 */
// マーカーはセッション台帳と同様に実行の開始時点で区切る。
// 同じPRの前回レビューの項目は除くので、新規実行は再開・再始動ともに0から始まる。
// 形式が不正なら履歴なしの空マーカーとし、上限判定では最も緩い側に倒す。
// 最終的な上限はセッション台帳の項目数とワークフローの MAX_ATTEMPTS で定める。
export function readResumeMarker(planPath: string): ResumeMarker {
  return parseMarker(
    readLedgerFile(resumeMarkerPath(planPath)),
    planPath,
    planMtimeMs(planPath),
  );
}

/**
 * Parse and fence marker text that has already been read. Like
 * `parseSessions`, the plan mtime is an argument: the writers pass the value
 * they stamp into the new entry, so one stat serves the fence and the entry
 * both, and a transient stat fault inside a second stat cannot fence-drop
 * every recorded resume while the writer proceeds to rewrite the file.
 */
// 読み取り済みのマーカーテキストを解析し、今回の実行に属するものに絞る。
// parseSessions と同じく計画の更新時刻は引数で受け、新規項目の時刻と境界に1回の stat を共用する。
// 別の stat の一時障害で既存の再開をすべて除いたまま、書き手がファイルを書き直すことを防ぐ。
function parseMarker(
  text: string | null,
  planPath: string,
  planMtime: number | null,
): ResumeMarker {
  try {
    if (text === null) return emptyMarker();
    const parsed = JSON.parse(text) as unknown;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      (parsed as ResumeMarker).schemaVersion !== 1
    ) {
      return emptyMarker();
    }
    const epoch = runEpochMs(planPath);
    const ceiling = runCeilingMs();
    const raw = parsed as ResumeMarker;
    const seenResume = new Set<string>();
    const seenRestart = new Set<string>();
    const resumes = Array.isArray(raw.resumes)
      ? raw.resumes
          .filter(
            (e) =>
              typeof e === 'object' &&
              e !== null &&
              typeof e.sessionId === 'string' &&
              // Same closed charset as the session ledger: these ids have the
              // same address semantics, and one read path applying the gate
              // while the other does not is how a threat model rots.
              // ID はセッション台帳と同じ許可文字に限る。
              // どちらのIDも同じく場所を指すため、読み取り経路によって入力条件が違うと想定する保護が崩れる。
              SESSION_ID_RE.test(e.sessionId) &&
              typeof e.atMs === 'number' &&
              e.atMs >= epoch &&
              e.atMs <= ceiling &&
              // The same exact plan fence as the session ledger, for the
              // same reason: the window alone is inexact by its own slack,
              // and a previous run's resumes surviving into a fresh run
              // arrive with the cap already spent — this reader's own doc
              // promises "a fresh run always starts at zero".
              // セッション台帳と同じ理由で、計画の更新時刻を照合する。
              // 時間窓だけでは許容幅内に前回の再開が残り、新規実行がすでに上限を消費した状態で始まってしまう。
              // この読み取り側の説明どおり、新規は常にゼロからとする。
              typeof e.planMtimeMs === 'number' &&
              planMtime !== null &&
              Math.abs(e.planMtimeMs - planMtime) <= PLAN_MTIME_TOLERANCE_MS &&
              // Duplicates would each consume a RESUME_MAX slot and refuse a
              // legitimate continuation.
              // 重複をそれぞれ RESUME_MAX の1枠として数えて正当な継続を拒否しないようにする。
              !seenResume.has(sessionPathKey(e.sessionId)) &&
              (seenResume.add(sessionPathKey(e.sessionId)), true),
          )
          .slice(0, MAX_LEDGER_ENTRIES)
      : [];
    const restarts = Array.isArray(raw.restarts)
      ? raw.restarts
          .filter(
            (e) =>
              typeof e === 'object' &&
              e !== null &&
              typeof e.reason === 'string' &&
              typeof e.atMs === 'number' &&
              e.atMs >= epoch &&
              e.atMs <= ceiling &&
              typeof e.planMtimeMs === 'number' &&
              planMtime !== null &&
              Math.abs(e.planMtimeMs - planMtime) <= PLAN_MTIME_TOLERANCE_MS &&
              // Dedup for the same reason resumes dedup: each duplicate
              // spends the once-per-review restart bound again.
              // 再開と同じ理由で重複を除く。
              // 重複の件数だけ、レビューにつき1回の再始動枠を消費してしまう。
              !seenRestart.has(`${e.reason}@${e.atMs}`) &&
              (seenRestart.add(`${e.reason}@${e.atMs}`), true),
          )
          // Validated first, like the ledger and the resumes above: sliced
          // raw, junk at the front hides the real restart and the
          // once-per-review bound resets.
          // 台帳と再開と同じく先に検証する。
          // 生の並びで上限を切ると先頭の無効項目が実際の再始動を隠し、レビュー1回ごとの上限がリセットされてしまう。
          .slice(0, MAX_LEDGER_ENTRIES)
      : [];
    return { schemaVersion: 1, resumes, restarts };
  } catch {
    return emptyMarker();
  }
}

// 【補足】マーカー全体をアトミックに書き直す。失敗しても例外を外に出さない（記帳用のため）。
function writeMarker(planPath: string, marker: ResumeMarker): void {
  try {
    const dir = promptRecordDir(planPath);
    mkdirSync(dir, { recursive: true });
    atomicWriteFileSync(resumeMarkerPath(planPath), JSON.stringify(marker), {
      noFollow: true,
    });
  } catch {
    // Bookkeeping only.
    // 記帳のみ。
  }
}

/**
 * Record a successful `--resume` continuation under the current session.
 * One entry per session, like the session ledger's own guard: a session
 * resumes a run at most once, so a repeated call is a caller-side retry and
 * must not spend the resume cap twice.
 */
// 成功した --resume による継続を現在のセッションで記録する。
// セッション台帳と同様、1セッションにつき1項目。
// 同一セッションが一つの実行を再開するのは1回までで、同じ呼び出しの繰り返しは呼び出し側の再試行なので、再開回数を重複消費しない。
// 【補足】呼び出し元: review/fetch-pr.ts の --resume 処理（全ての検査が通った後に呼ばれ、
// これが resumeAuthorized() による過去証拠の参照許可の根拠になる）。
export function recordResume(
  planPath: string,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): void {
  const id = env['QWEN_CODE_SESSION_ID']?.trim();
  if (!id || !SESSION_ID_RE.test(id)) return;
  const mtime = planMtimeMs(planPath);
  // Same refusal as the session ledger: an entry that cannot say which plan
  // it saw is dropped on every read, so writing it would be a dead write.
  // セッション台帳と同じ理由で拒否する。
  // どの計画を参照したか分からない項目は毎回読み取りで除くため、書き込んでも記録としては使えない。
  if (mtime === null) return;
  // Same single-read decision as `appendRunSession`: the guard and the
  // parse consume ONE read, so a transient fault clearing between two reads
  // cannot make the guard see a healthy marker while the parse holds the
  // empty fallback — which `writeMarker` would then commit, erasing every
  // recorded resume and restart.
  // appendRunSession と同じく、一度の読み取りで判断する。
  // 検査と解析で同じ結果を共有し、読み取りの間に一時障害が解消して検査側は正常なマーカー、解析側は空の代替値を持つ事態を防ぐ。
  // 後者が writeMarker に渡ると、記録済みの再開と再始動をすべて消してしまう。
  const markerPath = resumeMarkerPath(planPath);
  const occ = ledgerOccupant(markerPath);
  if (occ.kind === 'refused') return;
  const marker = parseMarker(
    occ.kind === 'ok' ? occ.text : null,
    planPath,
    mtime,
  );
  if (
    marker.resumes.some(
      (r) => sessionPathKey(r.sessionId) === sessionPathKey(id),
    )
  )
    return;
  healPlant(markerPath, occ);
  marker.resumes.push({ sessionId: id, atMs: nowMs, planMtimeMs: mtime });
  writeMarker(planPath, marker);
}

/**
 * Record a restart-for-head-movement (the skill's once-per-review event).
 * Deduplicated by reason: the event is at-most-once by rule, so a repeated
 * identical call is a caller-side retry, not a second restart.
 */
// head の移動による再始動を記録する。
// スキルではレビューごとに1回だけであり、同じ理由の複数回の呼び出しは呼び出し側の再試行として重複を除き、2回目の再始動とは数えない。
// 【補足】呼び出し元: review/fetch-pr.ts（PR の head が移動して再始動するとき）。
export function recordRestart(
  planPath: string,
  reason: string,
  nowMs: number = Date.now(),
): void {
  const mtime = planMtimeMs(planPath);
  if (mtime === null) return;
  // Single-read decision; see `recordResume`.
  // 一度の読み取りで判断する。
  // recordResume を参照。
  const markerPath = resumeMarkerPath(planPath);
  const occ = ledgerOccupant(markerPath);
  if (occ.kind === 'refused') return;
  const marker = parseMarker(
    occ.kind === 'ok' ? occ.text : null,
    planPath,
    mtime,
  );
  if (marker.restarts.some((r) => r.reason === reason)) return;
  healPlant(markerPath, occ);
  marker.restarts.push({ atMs: nowMs, reason, planMtimeMs: mtime });
  writeMarker(planPath, marker);
}
