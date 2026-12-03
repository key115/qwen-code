/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Cross-session file attachments.
 *
 * Both peers share a filesystem, so the sender ships absolute paths rather than
 * bytes. The receiver copies each file into its *own* uploads directory — the
 * one `isInboundUploadPath` exempts — and rewrites the body with `@"path"`
 * references so the existing mention pipeline reads them.
 *
 * Copying rather than referencing the sender's path matters twice over: the
 * sender stays free to delete its original, and the read the model is granted
 * without a prompt is confined to this session's own uploads directory.
 *
 * Which file a peer chooses to send is *not* constrained here, and cannot be:
 * the sender may name any absolute path it can read, exactly as
 * {@link describePeerFiles} allows. What bounds that is the inbound gate —
 * accept, hold or refuse — plus the attachment count the approval dialog
 * discloses. This module's job is to keep the copy inside our own directory and
 * to reject a reference we could not have produced ourselves.
 *
 * 日本語
 * セッション間メッセージのファイル添付。
 *
 * 両方のピアは同じファイルシステムを共有しているので、送信側はバイト列ではなく絶対パスを送る。
 * 受信側は各ファイルを *自分自身の* アップロード用ディレクトリ（`isInboundUploadPath` が
 * 権限確認を免除しているディレクトリ）にコピーし、本文を `@"path"` 参照付きに書き換える。
 * これで既存のメンション処理（@ファイル参照を読み込む仕組み）がそのファイルを読む。
 *
 * 送信側のパスを参照するのではなくコピーすることには 2 つの意味がある。送信側は元ファイルを
 * 自由に削除できるし、モデルが確認なしで読める範囲をこのセッション自身のアップロード
 * ディレクトリに限定できる。
 *
 * ピアがどのファイルを送るかはここでは制約しないし、制約できない。送信側は自分が読める任意の
 * 絶対パスを指定でき、それは {@link describePeerFiles} が許すとおりである。それを抑えるのは
 * 受信側のゲート（受け入れ・保留・拒否）と、承認ダイアログで開示される添付ファイル数である。
 * このモジュールの仕事は、コピーを自分のディレクトリ内に留めることと、自分では作りえなかった
 * 参照を拒否することだ。
 *
 * 【補足】このファイルの役割と呼び出し元:
 * - 送信側: agents/teams/agent-team-tools.ts（SendMessage）が describePeerFiles() でパスを検証
 * - 受信側: messaging/uds-server.ts が materializePeerFiles() でコピーし injectPeerFilePrefix() で本文に参照を付ける
 * - 後始末: messaging/inbound-policy.ts が、拒否・期限切れになった保留メッセージの添付を discardPeerFiles() で削除
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { homedir } from 'node:os';
import { BRAND_CLI_SLUG, ENV_PRODUCT_HOME } from '../config/brand.js';
import { runLogger } from '../utils/runLogger.js';
import { sanitizeForDisplay } from './peer-message-preview.js';

/** Most files one message may carry. （1 つのメッセージに添付できる最大ファイル数） */
export const MAX_PEER_FILES = 10;

// 【補足】保存先は `$QWEN_HOME/uploads/<sessionId>`（環境変数が無ければ `~/.<BRAND_CLI_SLUG>/uploads/<sessionId>`、既定は `~/.qwen-code/...`）。
// セッションごとに分けることで、他セッションの添付を誤って読んだり消したりしない。
/** Keep attachment production separate from permission path matching. （添付ファイルの生成先の決定を、権限判定のパス照合とは別に保つ） */
export function getInboundUploadDir(sessionId: string): string {
  const base = process.env[ENV_PRODUCT_HOME] ||
    path.join(homedir(), `.${BRAND_CLI_SLUG}`);
  return path.join(base, 'uploads', sessionId);
}

/** Largest single file we will copy. （コピーする 1 ファイルの最大サイズ。50 MiB） */
export const MAX_PEER_FILE_BYTES = 50 * 1024 * 1024;

/** Longest sanitized filename retained. （サニタイズ後のファイル名として残す最大長） */
const MAX_SAFE_NAME_LENGTH = 64;

/** Wire shape of one attachment reference. （通信路上での、1 つの添付ファイル参照の形） */
export interface PeerFileRef {
  path: string;
  name: string;
  bytes: number;
}

// 【補足】describePeerFiles() の結果。files: 送ってよい参照、rejected: 除外したものと理由（人間が読む文）。
export interface PeerFileValidation {
  files: PeerFileRef[];
  rejected: string[];
}

/**
 * Validates sender-side paths, returning the references to put on the wire and
 * the human-readable reasons for anything skipped.
 *
 * 日本語
 * 送信側のパスを検証し、通信路に載せる参照と、スキップしたものについて人間が読める理由を返す。
 * 【補足】チェック内容: 絶対パスか / 通常ファイルか / サイズ上限以内か / 読めるか。
 * 上限（10 件）を超えた分は個別に調べず、件数だけ rejected に記録する。
 */
export async function describePeerFiles(
  paths: readonly string[],
): Promise<PeerFileValidation> {
  const files: PeerFileRef[] = [];
  const rejected: string[] = [];

  for (const candidate of paths.slice(0, MAX_PEER_FILES)) {
    if (!path.isAbsolute(candidate)) {
      rejected.push(`${candidate} (not an absolute path)`);
      continue;
    }
    try {
      const stat = await fs.stat(candidate);
      if (!stat.isFile()) {
        rejected.push(`${candidate} (not a regular file)`);
        continue;
      }
      if (stat.size > MAX_PEER_FILE_BYTES) {
        rejected.push(`${candidate} (exceeds ${MAX_PEER_FILE_BYTES} bytes)`);
        continue;
      }
      files.push({
        path: candidate,
        name: path.basename(candidate),
        bytes: stat.size,
      });
    } catch {
      rejected.push(`${candidate} (unreadable)`);
    }
  }

  if (paths.length > MAX_PEER_FILES) {
    rejected.push(`${paths.length - MAX_PEER_FILES} file(s) beyond the limit`);
  }
  return { files, rejected };
}

/** Whether a value parsed off the wire is a usable attachment reference. （通信路から解析した値が、使える添付参照かどうか） */
export function isPeerFileRef(value: unknown): value is PeerFileRef {
  if (typeof value !== 'object' || value === null) return false;
  const ref = value as Partial<PeerFileRef>;
  return (
    typeof ref.path === 'string' &&
    ref.path.length > 0 &&
    typeof ref.name === 'string' &&
    typeof ref.bytes === 'number'
  );
}

// 【補足】ファイル名として安全な形にする。ディレクトリ部分を除き（パストラバーサル対策）、
// 英数字と `._-` 以外を `_` に置き換え、長さを制限する。空になったら 'attachment'。
function safeFileName(name: string): string {
  const base = path.basename(name).replace(/[^A-Za-z0-9._-]/g, '_');
  const trimmed = base.slice(0, MAX_SAFE_NAME_LENGTH);
  return trimmed.length > 0 ? trimmed : 'attachment';
}

/**
 * A peer-authored name, bounded for text a human will read.
 *
 * Deliberately not {@link safeFileName}: that exists to make a name safe as a
 * *filename* and replaces everything outside `[A-Za-z0-9._-]`, which turns
 * `报告 final.pdf` into `___final.pdf`. Rejected attachments are named in the
 * message body, so what is needed there is display safety, which
 * {@link sanitizeForDisplay} provides without mangling non-ASCII names.
 *
 * 日本語
 * ピアが付けた名前を、人間が読むテキスト向けに長さを制限したもの。
 *
 * あえて {@link safeFileName} は使わない。あちらは名前を *ファイル名* として安全にするためのもので、
 * `[A-Za-z0-9._-]` 以外をすべて置き換えるため、`报告 final.pdf` が `___final.pdf` になってしまう。
 * 拒否された添付はメッセージ本文の中で名前を示すので、そこで必要なのは表示上の安全性であり、
 * {@link sanitizeForDisplay} なら非 ASCII の名前を壊さずにそれを提供できる。
 */
function displayName(name: string): string {
  const cleaned = sanitizeForDisplay(name).trim().slice(0, MAX_SAFE_NAME_LENGTH);
  return cleaned.length > 0 ? cleaned : 'attachment';
}

/**
 * Whether a reference off the wire names a file we are willing to read.
 *
 * The sender checks this too ({@link describePeerFiles}), but a peer is free not
 * to be our sender: a relative path here would resolve against *our* working
 * directory rather than against anything the sender could see.
 *
 * 日本語
 * 通信路から来た参照が、読んでもよいファイルを指しているかどうか。
 *
 * 送信側もこれを確認している（{@link describePeerFiles}）が、ピアが自分たちの送信実装を
 * 使っているとは限らない。ここで相対パスを許すと、送信側から見えるものではなく *こちらの*
 * 作業ディレクトリを基準に解決されてしまう。
 */
function isReadableRefPath(candidate: string): boolean {
  return path.isAbsolute(candidate) && !candidate.includes('\0');
}

// 【補足】materializePeerFiles() の結果。received: コピーできた数、paths: コピー先の絶対パス、
// rejected: 渡せなかった添付の表示名。
export interface MaterializedPeerFiles {
  received: number;
  paths: string[];
  rejected: string[];
}

/**
 * Copies inbound attachments into this session's uploads directory.
 *
 * Best-effort per file: one unreadable attachment does not discard the message.
 * The caller must have already applied a `refuse` policy — nothing here should
 * run for a message this session declined.
 *
 * 日本語
 * 受信した添付ファイルを、このセッションのアップロード用ディレクトリにコピーする。
 *
 * ファイル単位のベストエフォート: 1 つの添付が読めなくてもメッセージ全体は捨てない。
 * 呼び出し側は事前に `refuse`（拒否）ポリシーを適用済みでなければならない。
 * このセッションが断ったメッセージに対して、ここの処理が走ってはならない。
 *
 * 【補足】手順:
 *   1. 形式の正しい参照だけを最大 10 件に絞る
 *   2. 保存先ディレクトリを 0700（本人のみアクセス可）で作成
 *   3. 各ファイルについて、絶対パス・通常ファイル・サイズを確認し、ランダムな接頭辞付きの名前でコピー
 *   4. コピーしたファイルは 0600（本人のみ読み書き可）にする
 */
export async function materializePeerFiles(
  refs: readonly unknown[],
  sessionId: string,
): Promise<MaterializedPeerFiles> {
  const targetDir = getInboundUploadDir(sessionId);
  const result: MaterializedPeerFiles = {
    received: 0,
    paths: [],
    rejected: [],
  };

  const valid = refs.filter(isPeerFileRef).slice(0, MAX_PEER_FILES);
  if (valid.length === 0) return result;

  try {
    await fs.mkdir(targetDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    runLogger.debug(`[peer-files] Cannot create ${targetDir}: ${error}`);
    return result;
  }

  for (const ref of valid) {
    // Reported rather than filtered out: an attachment silently dropped is one
    // the model does not know it was denied, and `injectPeerFilePrefix` already
    // has somewhere to say so.
    // 黙って除外するのではなく報告する。黙って捨てた添付は、拒否されたことをモデルが知りようがない。
    // `injectPeerFilePrefix` にはそれを伝える場所が既に用意されている。
    if (!isReadableRefPath(ref.path)) {
      result.rejected.push(displayName(ref.name));
      continue;
    }
    try {
      const stat = await fs.stat(ref.path);
      if (!stat.isFile() || stat.size > MAX_PEER_FILE_BYTES) {
        result.rejected.push(displayName(ref.name));
        continue;
      }
      const destination = path.join(
        targetDir,
        // A timestamp and a per-message index are not unique across messages:
        // two copied in the same millisecond with the same basename landed on
        // one path, so the second overwrote the first and left the first
        // message's recorded attachment pointing at the second's bytes.
        // タイムスタンプとメッセージ内の連番では、メッセージをまたいだ一意性がない。
        // 同じミリ秒に同じファイル名の 2 つをコピーすると同じパスになり、2 つ目が 1 つ目を上書きして、
        // 1 つ目のメッセージに記録された添付が 2 つ目の内容を指してしまった。そのため UUID を使う。
        `peer-${randomUUID().slice(0, 8)}-${safeFileName(ref.name)}`,
      );
      await fs.copyFile(ref.path, destination);
      await fs.chmod(destination, 0o600).catch(() => {});
      result.paths.push(destination);
      result.received += 1;
    } catch (error) {
      runLogger.debug(`[peer-files] Failed to copy ${ref.name}: ${error}`);
      result.rejected.push(displayName(ref.name));
    }
  }
  return result;
}

/**
 * Removes attachments copied for a message this session did not accept.
 *
 * The counterpart to {@link materializePeerFiles}. A held message's files are
 * written on arrival — deferring the copy would re-read the sender's paths
 * minutes later and approve different bytes than were described — so denying,
 * expiring or evicting one has to clean up after itself.
 *
 * Confined to the session's own uploads directory: a path that resolves outside
 * it is ignored rather than followed, so a forged entry cannot turn a denial
 * into an arbitrary unlink. Best-effort and never throws — a leftover file in
 * our own uploads directory is untidy, not unsafe, and is not worth failing a
 * denial over.
 *
 * 日本語
 * このセッションが受け入れなかったメッセージのためにコピーした添付を削除する。
 *
 * {@link materializePeerFiles} の対になる処理。保留中のメッセージのファイルは到着時に書き込まれる
 * （コピーを後回しにすると、数分後に送信側のパスを読み直すことになり、説明されたものと違う内容を
 * 承認してしまう恐れがある）。そのため、拒否・期限切れ・追い出し（evict）のときは自分で後始末が必要になる。
 *
 * 対象はこのセッション自身のアップロード用ディレクトリに限られる。その外に解決されるパスは
 * 辿らずに無視するので、偽造されたエントリによって拒否操作が任意ファイルの削除（unlink）に
 * 化けることはない。ベストエフォートで決して例外を投げない。自分のアップロード用ディレクトリに
 * ファイルが残っても散らかっているだけで危険ではなく、そのために拒否処理を失敗させる価値はない。
 * 【補足】判定は「解決後のパスの親ディレクトリがちょうど保存先と一致するか」で行う
 * （サブディレクトリや `..` を含むパスはすべて対象外になる）。
 *
 * @returns how many files were removed.（削除したファイル数）
 */
export async function discardPeerFiles(
  paths: readonly string[],
  sessionId: string,
): Promise<number> {
  if (paths.length === 0) return 0;
  const targetDir = path.resolve(getInboundUploadDir(sessionId));
  let removed = 0;

  for (const candidate of paths) {
    const resolved = path.resolve(candidate);
    if (path.dirname(resolved) !== targetDir) {
      runLogger.debug(
        `[peer-files] Refusing to discard ${candidate}: outside ${targetDir}`,
      );
      continue;
    }
    try {
      await fs.unlink(resolved);
      removed += 1;
    } catch (error) {
      runLogger.debug(`[peer-files] Failed to discard ${candidate}: ${error}`);
    }
  }
  return removed;
}

/**
 * Prefixes a body with `@"path"` references so the mention pipeline reads the
 * copied files. Rejected attachments are named explicitly rather than dropped
 * silently, so the model is not led to believe it saw them.
 *
 * 日本語
 * 本文の前に `@"path"` 参照を付け、メンション処理がコピーしたファイルを読むようにする。
 * 拒否された添付は黙って捨てずに名前を明示するので、モデルがそれを見たと誤解することはない。
 * 【補足】出力例: `@"/home/u/.qwen-code/uploads/s1/peer-1a2b3c4d-log.txt" 本文\n[Attachments not delivered: big.bin]`
 */
export function injectPeerFilePrefix(
  text: string,
  materialized: MaterializedPeerFiles,
): string {
  if (materialized.received === 0 && materialized.rejected.length === 0) {
    return text;
  }
  const refs = materialized.paths.map((p) => `@"${p}"`).join(' ');
  const note =
    materialized.rejected.length > 0
      ? `\n[Attachments not delivered: ${materialized.rejected.join(', ')}]`
      : '';
  return refs ? `${refs} ${text}${note}` : `${text}${note}`;
}
