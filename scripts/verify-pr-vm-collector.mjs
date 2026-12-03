#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Bounded content-only artifact collector over a per-round Unix domain socket
 * (host endpoint of virtio-vsock or provider gateway) per design D5.
 *
 * Protocol:
 *   1. Handshake: guest sends `guest-vsock-ready` (17 B), host replies
 *      `host-vsock-ack` (14 B).
 *   2. Frames: 1-byte ASCII kind + 4-byte big-endian uint32 length + payload:
 *      - `H`: hello (`collector-v1` or `report-v1`)
 *      - `B`: file-begin (8-byte big-endian uint64 size + flat UTF-8 filename)
 *      - `C`: file-chunk (raw bytes, <= maxChunkBytes)
 *      - `E`: file-end (64-byte lowercase hex SHA-256)
 *      - `R`: round-end (0-byte payload; commits pending files atomically)
 *   3. Reply: `O` + reason on success, `E` + reason on refusal.
 *
 * Never accepts tar archives, symlinks, file modes, device nodes, or
 * caller-supplied host paths. Any refusal, truncation, or timeout removes
 * every pending file and reports a non-complete `outputStatus`.
 *
 * 日本語
 * ラウンドごとの Unix ドメインソケット（virtio-vsock またはプロバイダーゲートウェイのホスト側端点）
 * 上で動く、サイズ上限付き・ファイル内容のみの成果物回収器（設計 D5）。
 *
 * プロトコル:
 *   1. ハンドシェイク: ゲストが `guest-vsock-ready`（17 バイト）を送り、ホストが
 *      `host-vsock-ack`（14 バイト）を返す。
 *   2. フレーム: 1 バイトの ASCII 種別 + 4 バイトのビッグエンディアン uint32 長 + ペイロード:
 *      - `H`: hello（`collector-v1` または `report-v1`）
 *      - `B`: ファイル開始（8 バイトのビッグエンディアン uint64 サイズ + 階層なしの UTF-8 ファイル名）
 *      - `C`: ファイルチャンク（生バイト列、maxChunkBytes 以下）
 *      - `E`: ファイル終了（64 文字の小文字 16 進 SHA-256）
 *      - `R`: ラウンド終了（ペイロード 0 バイト。保留中のファイルをまとめて確定する）
 *   3. 応答: 成功時は `O` + 理由、拒否時は `E` + 理由。
 *
 * tar アーカイブ、シンボリックリンク、ファイルモード、デバイスノード、呼び出し側が指定する
 * ホスト上のパスは決して受け付けない。拒否・途中切断・タイムアウトのいずれかが起きたら、
 * 保留中のファイルをすべて削除し、complete 以外の `outputStatus` を報告する。
 */

// 【補足】このファイルの役割:
// `/verify-pr` の microVM（ゲスト）が作ったレポートやスクリーンショット等の成果物を、
// ホスト側で安全に受け取って保管庫ディレクトリ（vault）へ保存する。ゲストは信頼しない前提なので、
// ファイル名・サイズ・内容（制御文字や PNG シグネチャ）・ハッシュを全て検証し、
// 「全部正しく届いたときだけ全部を確定」するトランザクション的な動きをする。
// 利用元: scripts/verify-pr-vm-runner.mjs 等（CLI としても `node scripts/verify-pr-vm-collector.mjs
// --socket ... --vault ...` で単独起動できる）。ゲスト側の送信実装は
// scripts/verify-pr-vm-guest-runner.py。validateSocketPathLength() は
// scripts/verify-pr-vm-channel.mjs からも import される。テストは scripts/tests/verify-pr-vm-collector.test.js。

import { createHash } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { isEntryPoint } from './lib/entry-point.js';

// 【補足】公開定数:
// - GREETING / ACK: ハンドシェイクの固定バイト列。
// - LINUX_MAX_UDS_BYTES: Linux の sockaddr_un.sun_path は 108 バイト（終端 NUL 込み）なので 107。
// - AUTHORITY_FILENAMES: ホストが「判定の根拠」として自分で書くファイル名。ゲストがこれらを
//   送り込んで結果を偽装できないよう、大文字小文字を問わず受け付けない。
// - RESERVED_SUBDIRS: evidence/（PNG 証跡）と logs/ はサブディレクトリ専用の名前空間。
// - DEFAULT_ALLOWED_FILES: 最上位に置いてよいテキスト/JSON ファイル名の許可リスト。
export const GREETING = Buffer.from('guest-vsock-ready', 'ascii');
export const ACK = Buffer.from('host-vsock-ack', 'ascii');
export const LINUX_MAX_UDS_BYTES = 107;
export const AUTHORITY_FILENAMES = new Set([
  'boundary.json',
  'boundary-gate.json',
  'execution-record.json',
]);
export const RESERVED_SUBDIRS = new Set(['evidence', 'logs']);
export const DEFAULT_ALLOWED_FILES = new Set([
  'report.md',
  'verdict.txt',
  'assertions.json',
  'mutations.json',
  'comment.md',
]);

const FLAT_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const EVIDENCE_PNG_RE = /^evidence\/([0-9]{2}-[a-z0-9][a-z0-9-]{0,61}\.png)$/;
const LOG_FILE_RE =
  /^logs\/([A-Za-z0-9][A-Za-z0-9._-]{0,62}\.(?:log|txt|json))$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SHA256_RE = /^[0-9a-f]{64}$/;
const VALID_HELLOS = new Set(['collector-v1', 'report-v1']);

// 【補足】プロトコル違反などで回収を拒否するときに投げる専用例外。outputStatus（'rejected' 等）と
// reason（応答に載せる理由文字列）を持ち、conn.on('data') の catch で failTransaction() に変換される。
class CollectorRejected extends Error {
  constructor(outputStatus, reason) {
    super(reason);
    this.outputStatus = outputStatus;
    this.reason = reason;
  }
}

/**
 * Validates collector relative paths: top-level contracted text/JSON files,
 * `evidence/<NN>-<kebab>.png` screenshots, and `logs/<flat>.{log,txt,json}`
 * logs. Rejects traversal, backslashes, NUL, invalid UTF-8, deep nesting, and
 * host authority filenames (case-insensitively).
 *
 * 日本語
 * 回収対象の相対パスを検証する。許可されるのは、契約で決まった最上位のテキスト/JSON ファイル、
 * `evidence/<NN>-<kebab>.png` 形式のスクリーンショット、`logs/<フラット名>.{log,txt,json}` 形式のログのみ。
 * パストラバーサル（..）、バックスラッシュ、NUL、不正な UTF-8、深い階層、
 * ホストの権威ファイル名（大文字小文字を区別せず）は拒否する。
 * 【補足】戻り値は `{ ok: true, name, kind: 'text'|'image'|'log', subdir, leaf }` または
 * `{ ok: false, reason }`。例外を投げず結果オブジェクトで返すので、呼び出し側（'B' フレーム処理）が
 * reason をそのまま拒否理由として使える。UTF-8 の往復変換で元のバイト列と一致するかを見て、
 * 不正なバイト列（置換文字 U+FFFD に化ける）を検出している。
 */
export function validateCollectorFilename(
  nameBytes,
  allowedFiles = DEFAULT_ALLOWED_FILES,
) {
  if (!Buffer.isBuffer(nameBytes) || nameBytes.length === 0) {
    return { ok: false, reason: 'invalid-name' };
  }
  if (nameBytes.includes(0)) {
    return { ok: false, reason: 'invalid-name' };
  }
  const decoded = nameBytes.toString('utf8');
  if (!Buffer.from(decoded, 'utf8').equals(nameBytes)) {
    return { ok: false, reason: 'invalid-name' };
  }
  if (decoded.includes('..') || decoded.includes('\\')) {
    return { ok: false, reason: 'invalid-name' };
  }
  if (decoded.includes('/')) {
    const evMatch = EVIDENCE_PNG_RE.exec(decoded);
    if (evMatch) {
      return {
        ok: true,
        name: decoded,
        kind: 'image',
        subdir: 'evidence',
        leaf: evMatch[1],
      };
    }
    const logMatch = LOG_FILE_RE.exec(decoded);
    if (logMatch) {
      if (AUTHORITY_FILENAMES.has(logMatch[1].toLowerCase())) {
        return { ok: false, reason: 'authority-file' };
      }
      return {
        ok: true,
        name: decoded,
        kind: 'log',
        subdir: 'logs',
        leaf: logMatch[1],
      };
    }
    return { ok: false, reason: 'invalid-name' };
  }
  if (!FLAT_FILENAME_RE.test(decoded)) {
    return { ok: false, reason: 'invalid-name' };
  }
  if (AUTHORITY_FILENAMES.has(decoded.toLowerCase())) {
    return { ok: false, reason: 'authority-file' };
  }
  if (RESERVED_SUBDIRS.has(decoded.toLowerCase())) {
    return { ok: false, reason: 'reserved-namespace' };
  }
  if (allowedFiles && !allowedFiles.has(decoded)) {
    return { ok: false, reason: 'disallowed-filename' };
  }
  return { ok: true, name: decoded, kind: 'text', subdir: null, leaf: decoded };
}

// 【補足】macOS（darwin）の sun_path は 104 バイトなので上限 103、Linux は 107。
// パスが長すぎると listen() が失敗したり黙って切り詰められたりするため、事前に検査する。
/** Checks that a Unix socket path fits within the OS sun_path byte budget. */
export function validateSocketPathLength(
  socketPath,
  platform = process.platform,
) {
  const bytes = Buffer.byteLength(socketPath, 'utf8');
  const limit = platform === 'darwin' ? 103 : LINUX_MAX_UDS_BYTES;
  if (bytes >= limit) {
    return {
      ok: false,
      bytes,
      limit,
      reason: `uds-path-too-long:${bytes}>=${limit}`,
    };
  }
  return { ok: true, bytes, limit };
}

// 【補足】タブ（9）・LF（10）・CR（13）以外の制御文字と DEL（127）が含まれるか調べる。
// テキスト成果物にエスケープシーケンス等を混ぜて、ホスト側の表示（端末や PR コメント）を
// 細工されるのを防ぐ。
function hasDisallowedControlByte(buf) {
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    if ((b < 32 && b !== 9 && b !== 10 && b !== 13) || b === 127) {
      return true;
    }
  }
  return false;
}

// 【補足】応答フレーム（種別 1 バイト + uint32BE 長 + ASCII の理由）を組み立てる。
function encodeReply(kind, reason) {
  const body = Buffer.from(reason, 'ascii');
  const hdr = Buffer.allocUnsafe(5);
  hdr[0] = kind.charCodeAt(0);
  hdr.writeUInt32BE(body.length, 1);
  return Buffer.concat([hdr, body]);
}

/**
 * Starts a single-round bounded collector listener on `socketPath` and writes
 * committed files into `vaultDir`. Resolves once one guest transaction finishes
 * (or times out) and the listener closes cleanly without polling delays.
 *
 * 日本語
 * `socketPath` で 1 ラウンド分の上限付き回収リスナーを起動し、確定したファイルを `vaultDir` に書き込む。
 * ゲストとのトランザクションが 1 回終わる（またはタイムアウトする）と、リスナーがポーリング待ちなしで
 * きれいに閉じた時点で完了する。
 *
 * 【補足】戻り値 `{ ready, done, close }`:
 *   - ready: listen 完了で resolve する Promise。
 *   - done: 回収結果 `{ outputStatus, reason, files, vaultEntries }` で resolve する Promise。
 *     outputStatus は 'complete' / 'rejected' / 'truncated' / 'timeout' / 'incomplete' のいずれか。
 *   - close(): ホスト側から打ち切る（outputStatus='incomplete'）。
 * 受け付ける接続は 1 本だけ（2 本目以降は即切断）。acceptDeadlineMs 以内に接続がなければ
 * 'accept-timeout'、接続後 readDeadlineMs 以内にラウンドが終わらなければ 'read-timeout'。
 */
export function startCollectorServer({
  socketPath,
  vaultDir,
  allowedFiles = DEFAULT_ALLOWED_FILES,
  maxFiles = 32,
  maxFileBytes = 2 * 1024 * 1024,
  maxTotalBytes = 20 * 1024 * 1024,
  maxFrameBytes = 4096,
  maxChunkBytes = 2048,
  maxOversizeDrainBytes = 2048,
  readDeadlineMs = 5000,
  acceptDeadlineMs = 45000,
  rejectControlChars = true,
  vmmUid = null,
  vmmGid = null,
}) {
  for (const [name, value] of Object.entries({
    maxFiles,
    maxFileBytes,
    maxTotalBytes,
    maxFrameBytes,
    maxChunkBytes,
    maxOversizeDrainBytes,
    readDeadlineMs,
    acceptDeadlineMs,
  })) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${name} must be a positive safe integer`);
    }
  }
  if (
    allowedFiles !== null &&
    (!(allowedFiles instanceof Set) ||
      [...allowedFiles].some((name) => typeof name !== 'string'))
  ) {
    throw new Error('allowedFiles must be null or a Set of strings');
  }
  if (typeof rejectControlChars !== 'boolean') {
    throw new Error('rejectControlChars must be a boolean');
  }
  const lenCheck = validateSocketPathLength(socketPath);
  if (!lenCheck.ok) {
    throw new Error(lenCheck.reason);
  }
  try {
    lstatSync(socketPath);
    throw new Error(`refusing existing socket path: ${socketPath}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  mkdirSync(vaultDir, { recursive: true, mode: 0o700 });

  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });

  let settled = false;
  let acceptTimer = null;
  let activeConnection = false;
  let currentConn = null;
  let cleanupActiveConnection = null;
  const server = createServer();

  // 【補足】回収処理を一度だけ終了させる。サーバーを閉じてソケットファイルを削除し、
  // vault の最終的な中身（空の予約サブディレクトリは削除）を一覧化して done を resolve する。
  const finish = (summary, { destroyActive = false } = {}) => {
    if (settled) return;
    settled = true;
    if (acceptTimer) clearTimeout(acceptTimer);
    if (destroyActive) {
      if (cleanupActiveConnection) cleanupActiveConnection();
      if (currentConn && !currentConn.destroyed) {
        currentConn.destroy();
      }
    }
    server.close(() => {
      try {
        unlinkSync(socketPath);
      } catch {
        // Already unlinked.
        // （訳）すでに削除済み。
      }
      const vaultEntries = [];
      for (const entry of readdirSync(vaultDir).sort()) {
        if (RESERVED_SUBDIRS.has(entry)) {
          const sub = join(vaultDir, entry);
          let isDir = false;
          try {
            const st = lstatSync(sub);
            isDir = st.isDirectory() && !st.isSymbolicLink();
          } catch {
            isDir = false;
          }
          if (!isDir) {
            vaultEntries.push(entry);
            continue;
          }
          const children = readdirSync(sub).sort();
          if (children.length === 0) {
            try {
              rmdirSync(sub);
            } catch {
              // Ignore cleanup failure.
              // （訳）後始末の失敗は無視する。
            }
          } else {
            for (const child of children) {
              vaultEntries.push(`${entry}/${child}`);
            }
          }
        } else {
          vaultEntries.push(entry);
        }
      }
      resolveDone({ ...summary, vaultEntries });
    });
  };

  server.on('connection', (conn) => {
    if (settled || activeConnection) {
      conn.destroy();
      return;
    }
    activeConnection = true;
    currentConn = conn;
    if (acceptTimer) {
      clearTimeout(acceptTimer);
      acceptTimer = null;
    }
    // 【補足】接続ごとの状態。stage は 'greeting' → 'hello' → 'frames' と進む状態機械。
    // buffer は未処理の受信バイト、openFile は書き込み中のファイル、completed は 'E' で
    // ハッシュ検証済みだが未確定（.pending のまま）のファイル群。draining/pendingReject は
    // 大きすぎるフレームを少し読み捨ててから拒否するための状態。
    let stage = 'greeting';
    let buffer = Buffer.alloc(0);
    let openFile = null;
    let totalBytes = 0;
    const completed = [];
    let finished = false;
    let draining = 0;
    let drainTimer = null;
    let pendingReject = null;

    // 【補足】未確定ファイル（書き込み中・検証済みの .pending）をすべて閉じて削除する。
    // 失敗時に中途半端な成果物を vault に残さないため。
    const cleanupPending = () => {
      if (openFile !== null) {
        try {
          closeSync(openFile.fd);
        } catch {
          // Ignore close error.
          // （訳）close の失敗は無視する。
        }
        try {
          unlinkSync(openFile.partial);
        } catch {
          // Ignore unlink error.
          // （訳）削除の失敗は無視する。
        }
        openFile = null;
      }
      for (const item of completed) {
        try {
          unlinkSync(item.partial);
        } catch {
          // Ignore unlink error.
          // （訳）削除の失敗は無視する。
        }
      }
      completed.length = 0;
    };

    const readTimer = setTimeout(() => {
      if (finished) return;
      finished = true;
      if (drainTimer) clearTimeout(drainTimer);
      cleanupPending();
      try {
        conn.end(encodeReply('E', 'read-timeout'));
      } catch {
        conn.destroy();
      }
      finish({ outputStatus: 'timeout', reason: 'read-timeout', files: [] });
    }, readDeadlineMs);

    cleanupActiveConnection = () => {
      finished = true;
      clearTimeout(readTimer);
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
      cleanupPending();
    };

    // 【補足】トランザクションを失敗で終える。未確定ファイルを全削除し、`E` 応答を送って finish()。
    const failTransaction = (outputStatus, reason) => {
      if (finished) return;
      finished = true;
      clearTimeout(readTimer);
      if (drainTimer) clearTimeout(drainTimer);
      cleanupPending();
      try {
        conn.end(encodeReply('E', reason));
      } catch {
        conn.destroy();
      }
      finish({ outputStatus, reason, files: [] });
    };

    // 【補足】受信バッファからフレームを取り出せるだけ取り出して処理する。データが足りなければ
    // return して次の 'data' イベントを待つ（TCP/UDS はメッセージ境界を保証しないため）。
    // 違反は CollectorRejected を throw し、呼び出し元の catch で failTransaction() に変換する。
    const processBuffer = () => {
      while (!finished) {
        if (draining > 0) {
          const take = Math.min(draining, buffer.length);
          buffer = buffer.subarray(take);
          draining -= take;
          if (draining === 0 && pendingReject) {
            if (drainTimer) {
              clearTimeout(drainTimer);
              drainTimer = null;
            }
            const rej = pendingReject;
            pendingReject = null;
            failTransaction(rej.outputStatus, rej.reason);
          }
          return;
        }

        if (stage === 'greeting') {
          if (buffer.length < GREETING.length) return;
          const got = buffer.subarray(0, GREETING.length);
          buffer = buffer.subarray(GREETING.length);
          if (!got.equals(GREETING)) {
            throw new CollectorRejected('rejected', 'bad-greeting');
          }
          conn.write(ACK);
          stage = 'hello';
          continue;
        }

        if (buffer.length < 5) return;
        const kind = String.fromCharCode(buffer[0]);
        const length = buffer.readUInt32BE(1);

        // 【補足】大きすぎるフレーム: 即座に切断すると未読データで RST になり、ゲストが拒否理由を
        // 受け取れない。そこで最大 maxOversizeDrainBytes だけ読み捨ててから（最長 200ms 待つ）拒否する。
        if (length > maxFrameBytes) {
          buffer = buffer.subarray(5);
          const bounded = Math.min(length, maxOversizeDrainBytes);
          const already = Math.min(bounded, buffer.length);
          buffer = buffer.subarray(already);
          draining = bounded - already;
          if (draining === 0) {
            throw new CollectorRejected('rejected', 'frame-too-large');
          }
          pendingReject = new CollectorRejected('rejected', 'frame-too-large');
          drainTimer = setTimeout(() => {
            if (pendingReject && !finished) {
              const rej = pendingReject;
              pendingReject = null;
              failTransaction(rej.outputStatus, rej.reason);
            }
          }, 200);
          return;
        }

        if (buffer.length < 5 + length) return;
        const payload = buffer.subarray(5, 5 + length);
        buffer = buffer.subarray(5 + length);

        if (stage === 'hello') {
          if (kind !== 'H' || !VALID_HELLOS.has(payload.toString('utf8'))) {
            throw new CollectorRejected('rejected', 'bad-hello');
          }
          stage = 'frames';
          continue;
        }

        // 【補足】'B'（ファイル開始）: サイズ上限・ファイル名・ファイル数・合計サイズ・重複を検証し、
        // `<名前>.pending` を O_EXCL | O_NOFOLLOW で新規作成する（既存ファイルやシンボリックリンクを
        // 経由した上書きを防ぐ）。BigInt はペイロードの uint64 を正確に読むため（JS の number は 2^53 まで）。
        if (kind === 'B') {
          if (openFile !== null || length < 9) {
            throw new CollectorRejected('rejected', 'unexpected-frame');
          }
          const sizeBig = payload.readBigUInt64BE(0);
          if (sizeBig > BigInt(maxFileBytes)) {
            throw new CollectorRejected('rejected', 'file-too-large');
          }
          const size = Number(sizeBig);
          const nameCheck = validateCollectorFilename(
            payload.subarray(8),
            allowedFiles,
          );
          if (!nameCheck.ok) {
            throw new CollectorRejected('rejected', nameCheck.reason);
          }
          if (nameCheck.kind === 'image' && size < PNG_MAGIC.length) {
            throw new CollectorRejected('rejected', 'invalid-png-signature');
          }
          if (completed.length >= maxFiles) {
            throw new CollectorRejected('rejected', 'too-many-files');
          }
          if (totalBytes + size > maxTotalBytes) {
            throw new CollectorRejected('rejected', 'total-too-large');
          }
          if (completed.some((item) => item.name === nameCheck.name)) {
            throw new CollectorRejected('rejected', 'duplicate-name');
          }
          let targetDir = vaultDir;
          if (nameCheck.subdir) {
            targetDir = join(vaultDir, nameCheck.subdir);
            try {
              const st = lstatSync(targetDir);
              if (st.isSymbolicLink() || !st.isDirectory()) {
                throw new CollectorRejected('rejected', 'vault-subdir-invalid');
              }
            } catch (error) {
              if (error instanceof CollectorRejected) throw error;
              if (error.code !== 'ENOENT') {
                throw new CollectorRejected('rejected', 'vault-subdir-invalid');
              }
              mkdirSync(targetDir, { mode: 0o700 });
            }
          }
          const partial = join(targetDir, `${nameCheck.leaf}.pending`);
          const destination = join(targetDir, nameCheck.leaf);
          const flags =
            fsConstants.O_WRONLY |
            fsConstants.O_CREAT |
            fsConstants.O_EXCL |
            (fsConstants.O_NOFOLLOW ?? 0);
          const fd = openSync(partial, flags, 0o600);
          openFile = {
            name: nameCheck.name,
            kind: nameCheck.kind,
            headerPrefix: Buffer.alloc(0),
            partial,
            destination,
            fd,
            declaredSize: size,
            remaining: size,
            digest: createHash('sha256'),
          };
          // 【補足】'C'（チャンク）: PNG なら先頭 8 バイトがマジックナンバーか確認し、テキストなら
          // 制御文字を拒否。書き込みつつ SHA-256 を更新し、残りバイト数を減らす。
        } else if (kind === 'C') {
          if (openFile === null) {
            throw new CollectorRejected('rejected', 'unexpected-frame');
          }
          if (length > maxChunkBytes || length > openFile.remaining) {
            throw new CollectorRejected('rejected', 'file-size-mismatch');
          }
          if (openFile.kind === 'image') {
            if (openFile.headerPrefix.length < PNG_MAGIC.length && length > 0) {
              const need = PNG_MAGIC.length - openFile.headerPrefix.length;
              openFile.headerPrefix = Buffer.concat([
                openFile.headerPrefix,
                payload.subarray(0, need),
              ]);
              if (
                openFile.headerPrefix.length === PNG_MAGIC.length &&
                !openFile.headerPrefix.equals(PNG_MAGIC)
              ) {
                throw new CollectorRejected(
                  'rejected',
                  'invalid-png-signature',
                );
              }
            }
          } else if (rejectControlChars && hasDisallowedControlByte(payload)) {
            throw new CollectorRejected('rejected', 'control-character');
          }
          if (length > 0) {
            const written = writeSync(openFile.fd, payload, 0, length);
            if (written !== length) {
              throw new CollectorRejected('rejected', 'vault-write-failed');
            }
            openFile.digest.update(payload);
            openFile.remaining -= length;
          }
          // 【補足】'E'（ファイル終了）: 宣言サイズ分を受け取ったか、ハッシュが一致するかを検証し、
          // completed に移す。この時点ではまだ .pending のまま（確定は 'R' で行う）。
        } else if (kind === 'E') {
          if (openFile === null || length !== 64) {
            throw new CollectorRejected('rejected', 'unexpected-frame');
          }
          if (openFile.remaining !== 0) {
            throw new CollectorRejected('rejected', 'file-size-mismatch');
          }
          if (
            openFile.kind === 'image' &&
            !openFile.headerPrefix.equals(PNG_MAGIC)
          ) {
            throw new CollectorRejected('rejected', 'invalid-png-signature');
          }
          const expectedHex = payload.toString('ascii');
          const actualHex = openFile.digest.digest('hex');
          if (!SHA256_RE.test(expectedHex) || expectedHex !== actualHex) {
            throw new CollectorRejected('rejected', 'digest-mismatch');
          }
          closeSync(openFile.fd);
          completed.push({
            name: openFile.name,
            partial: openFile.partial,
            destination: openFile.destination,
            bytes: openFile.declaredSize,
            sha256: actualHex,
          });
          totalBytes += openFile.declaredSize;
          openFile = null;
          // 【補足】'R'（ラウンド終了）: 全 .pending を本来の名前へ rename して確定し、`O complete` を返す。
          // ここまで来て初めて成果物が vault に現れる（全部成功か全部失敗かのトランザクション）。
        } else if (kind === 'R') {
          if (length !== 0 || openFile !== null || completed.length === 0) {
            throw new CollectorRejected('rejected', 'unexpected-frame');
          }
          const files = [];
          for (const item of completed) {
            renameSync(item.partial, item.destination);
            files.push({
              name: item.name,
              bytes: item.bytes,
              sha256: item.sha256,
            });
          }
          completed.length = 0;
          finished = true;
          clearTimeout(readTimer);
          conn.end(encodeReply('O', 'complete'));
          finish({ outputStatus: 'complete', reason: 'ok', files });
        } else {
          throw new CollectorRejected('rejected', 'unexpected-frame');
        }
      }
    };

    conn.on('data', (chunk) => {
      if (finished) return;
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      try {
        processBuffer();
      } catch (error) {
        if (error instanceof CollectorRejected) {
          failTransaction(error.outputStatus, error.reason);
        } else {
          failTransaction('rejected', 'collector-internal-error');
        }
      }
    });

    conn.on('end', () => {
      if (finished) return;
      if (pendingReject) {
        const rej = pendingReject;
        pendingReject = null;
        failTransaction(rej.outputStatus, rej.reason);
        return;
      }
      failTransaction('truncated', 'truncated-frame');
    });

    conn.on('error', () => {
      if (finished) return;
      failTransaction('truncated', 'peer-disconnect');
    });
  });

  // 【補足】listen 完了で resolve。ソケットを 0600 にし、指定があれば VMM ユーザーへ chown して、
  // ゲスト（VMM プロセス）だけが接続できるようにする。同時に acceptDeadlineMs のタイマーを開始する。
  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      try {
        chmodSync(socketPath, 0o600);
        if (Number.isInteger(vmmUid) && Number.isInteger(vmmGid)) {
          chownSync(socketPath, vmmUid, vmmGid);
        }
      } catch (error) {
        server.close();
        reject(error);
        return;
      }
      acceptTimer = setTimeout(() => {
        finish({
          outputStatus: 'timeout',
          reason: 'accept-timeout',
          files: [],
        });
      }, acceptDeadlineMs);
      resolve({ socketPath });
    });
  });

  return {
    ready,
    done,
    close: () =>
      finish(
        {
          outputStatus: 'incomplete',
          reason: 'closed-by-host',
          files: [],
        },
        { destroyActive: true },
      ),
  };
}

// 【補足】CLI エントリーポイント。引数を解析して startCollectorServer() を起動し、準備完了を
// `VERIFY_PR_COLLECTOR_READY socket=...` 行で stdout に通知する（親プロセスがこの行を待つ想定【推測】）。
// 結果 JSON を stdout（と --summary-out）へ出し、complete なら終了コード 0、それ以外は 1、引数エラーは 2。
async function main(argv) {
  let socketPath = null;
  let vaultDir = null;
  let summaryOut = null;
  let vmmUidRaw = null;
  let vmmGidRaw = null;
  let allowedFilesRaw = null;
  let readDeadlineMs = 5000;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--socket') socketPath = argv[(i += 1)] ?? null;
    else if (arg === '--vault') vaultDir = argv[(i += 1)] ?? null;
    else if (arg === '--summary-out') summaryOut = argv[(i += 1)] ?? null;
    else if (arg === '--vmm-uid') vmmUidRaw = argv[(i += 1)] ?? null;
    else if (arg === '--vmm-gid') vmmGidRaw = argv[(i += 1)] ?? null;
    else if (arg === '--allowed-files')
      allowedFilesRaw = argv[(i += 1)] ?? null;
    else if (arg === '--read-deadline-ms') {
      const val = Number(argv[(i += 1)]);
      if (!Number.isInteger(val) || val <= 0) {
        process.stderr.write(
          'verify-pr vm-collector: --read-deadline-ms requires a positive integer\n',
        );
        return 2;
      }
      readDeadlineMs = val;
    } else {
      process.stderr.write(`verify-pr vm-collector: unknown option ${arg}\n`);
      return 2;
    }
  }
  if (!socketPath || !vaultDir) {
    process.stderr.write(
      'Usage: node scripts/verify-pr-vm-collector.mjs --socket <uds> --vault <dir> [--summary-out <file>] [--allowed-files <csv>] [--vmm-uid <uid> --vmm-gid <gid>]\n',
    );
    return 2;
  }
  let allowedFiles = DEFAULT_ALLOWED_FILES;
  if (allowedFilesRaw !== null) {
    const names = allowedFilesRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (
      names.length === 0 ||
      names.some(
        (n) =>
          !FLAT_FILENAME_RE.test(n) ||
          n.includes('..') ||
          AUTHORITY_FILENAMES.has(n.toLowerCase()) ||
          RESERVED_SUBDIRS.has(n.toLowerCase()),
      )
    ) {
      process.stderr.write(
        'verify-pr vm-collector: --allowed-files requires comma-separated flat non-authority non-reserved filenames\n',
      );
      return 2;
    }
    allowedFiles = new Set(names);
  }
  let vmmUid = null;
  let vmmGid = null;
  if (vmmUidRaw !== null || vmmGidRaw !== null) {
    if (vmmUidRaw === null || vmmGidRaw === null) {
      process.stderr.write(
        'verify-pr vm-collector: --vmm-uid and --vmm-gid must be provided together\n',
      );
      return 2;
    }
    vmmUid = Number(vmmUidRaw);
    vmmGid = Number(vmmGidRaw);
    if (
      !Number.isInteger(vmmUid) ||
      vmmUid <= 0 ||
      !Number.isInteger(vmmGid) ||
      vmmGid <= 0
    ) {
      process.stderr.write(
        'verify-pr vm-collector: --vmm-uid and --vmm-gid require positive integers\n',
      );
      return 2;
    }
  }
  const srv = startCollectorServer({
    socketPath,
    vaultDir,
    allowedFiles,
    vmmUid,
    vmmGid,
    readDeadlineMs,
  });
  await srv.ready;
  process.stdout.write(`VERIFY_PR_COLLECTOR_READY socket=${socketPath}\n`);
  const summary = await srv.done;
  if (summaryOut) {
    writeFileSync(summaryOut, `${JSON.stringify(summary, null, 2)}\n`);
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  return summary.outputStatus === 'complete' ? 0 : 1;
}

// 【補足】このファイルが直接 `node` で実行されたときだけ main() を走らせる（import された場合は走らない）。
// Python の `if __name__ == '__main__':` に相当する。
if (isEntryPoint(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
