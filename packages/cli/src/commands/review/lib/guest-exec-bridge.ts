/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: レビュー対象 PR のビルド/テストを、ホストから隔離されたローカル微小 VM（microVM:
// firecracker / vfkit）の中で実行するための `guest-exec-v1` プロトコルのクライアント実装。
// 設計書: docs/design/2026-11-24-review-tiered-sandbox.md（Phase 2-B「本地 microVM guest-exec-v1 実時ブリッジ」）。
// - 呼び出し元: lib/sandboxed-exec.ts（executeViaGuestBridge / executeViaGuestBridgeSync / closeGuestSessionSync / reapVmWorker を
//   再エクスポートし、packages/cli/src/commands/review/build-test.ts・test-efficacy.ts・test-delta.ts がそれ経由で使う）、
//   lib/sandbox-backends.ts（validateBridgeSocketEndpoint でブリッジの UDS を検査）。
// - 通信路: Unix ドメインソケット（UDS）。各フレームは「1 バイトの ASCII 種別 + 4 バイトのビッグエンディアン長 + ペイロード」。
// - フレーム種別:
//     H = ハンドシェイク（クライアント→ゲスト、プロトコル名）  A = ハンドシェイク応答（ゲスト→クライアント）
//     F = ファイルのメタ情報（パス・サイズ・SHA-256）  D = ファイル内容の断片  V = ファイルの SHA-256（検証）
//     X = コマンド実行要求  C = セッション終了（後片付け）要求
//     O = 標準出力の断片  E = 標準エラーの断片  Z = 終了フレーム（終了コード・出力の SHA-256）  R = 拒否
// - 安全設計: ホストの作業ツリーを読み書き可能でマウントせず、通常ファイルの「内容だけ」を送る（D5）。
//   応答は Z フレームの欠落・途中切れ・上限超過・SHA-256 不一致をすべて失敗（fail closed）として扱い、誤って成功（exit 0）と報告しない。
// - 後片付け: closeGuestSessionSync でゲスト側のセッションを閉じ、reapVmWorker で VMM プロセスを実行ファイル名の照合付きで終了させる。

import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import { createConnection } from 'node:net';
import { basename, isAbsolute, join, posix, sep } from 'node:path';
import type { ReviewTeardownStatus } from './sandbox-trust.js';

export const GUEST_EXEC_PROTOCOL = 'guest-exec-v1';
/** Versioned cleanup handshake; command execution stays on `GUEST_EXEC_PROTOCOL`. */
// 後片付け用のバージョン付きハンドシェイク。コマンド実行は引き続き GUEST_EXEC_PROTOCOL を使う。
export const GUEST_EXEC_CLOSE_PROTOCOL = 'guest-exec-close-v2';
export const FRAME_HEADER_BYTES = 5;
export const DEFAULT_MAX_FRAME_BYTES = 256 * 1024;
export const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_WORKSPACE_FILES = 4096;
export const DEFAULT_MAX_WORKSPACE_FILE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_WORKSPACE_TOTAL_BYTES = 32 * 1024 * 1024;

// 【補足】上の定数: フレームヘッダーは 5 バイト、1 フレームの上限 256 KiB、出力全体の上限 8 MiB、
// 送るワークスペースはファイル数 4096・1 ファイル 4 MiB・合計 32 MiB まで。
// 下の 2 つは UDS のパス長の上限（sockaddr_un.sun_path の大きさから終端 NUL を引いたもの）。Linux は 108、macOS は 104 バイトの配列。
export const LINUX_MAX_UDS_BYTES = 107;
export const DARWIN_MAX_UDS_BYTES = 103;

export type GuestExecFrameKind =
  | 'H'
  | 'A'
  | 'F'
  | 'D'
  | 'V'
  | 'X'
  | 'C'
  | 'O'
  | 'E'
  | 'Z'
  | 'R';

// 【補足】文字列リテラル型のユニオン。Java の enum に近いが、実体はただの文字列で、型検査はコンパイル時だけ。
export type GuestWorkspaceMode = 'replace' | 'sync' | 'overlay' | 'reuse';

const VALID_WORKSPACE_MODES: ReadonlySet<string> = new Set([
  'replace',
  'sync',
  'overlay',
  'reuse',
]);

const VALID_FRAME_KINDS: ReadonlySet<string> = new Set([
  'H',
  'A',
  'F',
  'D',
  'V',
  'X',
  'C',
  'O',
  'E',
  'Z',
  'R',
]);

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SIGNAL_NAME_RE = /^SIG[A-Z0-9]+$/;
const WORKSPACE_SESSION_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const DEFAULT_SKIP_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
]);

// 【補足】ゲスト側のセッション ID は英数字と `._-` の 1〜64 文字に限り、`.` と `..` は除外する
// （ゲスト側でディレクトリ名に使われるため、パストラバーサルを防ぐ）。
export function validateWorkspaceSessionId(id: string): boolean {
  return WORKSPACE_SESSION_ID_RE.test(id) && id !== '.' && id !== '..';
}

function assertPositiveSafeInt(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive safe integer (got ${value})`);
  }
  return value;
}

export interface GuestExecFrame {
  kind: GuestExecFrameKind;
  payload: Buffer;
}

export interface WorkspaceFileEntry {
  path: string;
  content: Buffer;
  sha256: string;
}

export interface PackWorkspaceOptions {
  skipDirs?: ReadonlySet<string>;
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export type PackWorkspaceResult =
  | { ok: true; files: WorkspaceFileEntry[]; totalBytes: number }
  | { ok: false; reason: string };

export interface GuestExecRequest {
  runId?: string;
  command: string;
  workdir?: string;
  kind: 'install' | 'build' | 'test';
  timeoutMs: number;
  env: Record<string, string>;
  /** Optional host worktree directory packed by content (never RW-mounted). */
  // 内容をパックして送るホスト側ワークツリーのディレクトリ（省略可）。読み書き可能でマウントすることはない。
  workspaceDir?: string;
  /**
   * Optional guest-side session identifier so `install` -> `build` -> `test`
   * (or mutation probe overlays) share the same guest-resident workspace
   * without ever mounting or writing back to the host worktree.
   */
  // ゲスト側のセッション識別子（省略可）。`install` → `build` → `test`（あるいはミューテーション検査の上書き）が、
  // ホストのワークツリーをマウントしたり書き戻したりせずに、ゲスト内に常駐する同じワークスペースを共有できるようにする。
  workspaceSessionId?: string;
  /**
   * How the guest updates `workspaceSessionId`:
   * - `replace` (default when uploading): create/reset session dir with uploaded files.
   * - `sync`: remove all non-`node_modules` entries in session dir, then write uploaded files (preserves guest `node_modules` while reflecting deletions).
   * - `overlay`: write uploaded files on top of existing session dir without deleting existing files.
   * - `reuse`: upload no files; execute in the already-populated session dir.
   */
  // ゲストが workspaceSessionId のディレクトリをどう更新するか:
  // - `replace`（アップロード時の既定）: セッションディレクトリを作成または初期化し、アップロードしたファイルを置く。
  // - `sync`: `node_modules` 以外のすべての項目を削除してからアップロードしたファイルを書く（ゲストの node_modules を保ちつつ削除も反映する）。
  // - `overlay`: 既存ファイルを削除せず、既存のセッションディレクトリの上にアップロードしたファイルを書く。
  // - `reuse`: ファイルはアップロードせず、すでに中身のあるセッションディレクトリで実行する。
  workspaceMode?: GuestWorkspaceMode;
  packOptions?: PackWorkspaceOptions;
  maxFrameBytes?: number;
  maxOutputBytes?: number;
}

export interface GuestExecResult {
  ok: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  protocolError?: string;
}

export interface VmWorkerReapOptions {
  pid?: number;
  pidFile?: string;
  expectedExeTokens: readonly string[];
  killWaitMs?: number;
  psSpawn?: typeof spawnSync;
  signalProcess?: (pid: number, signal: NodeJS.Signals) => void;
  sleepMs?: (ms: number) => void;
}

export interface VmWorkerReapResult {
  status: ReviewTeardownStatus;
  pid?: number;
  detail?: string;
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

// 【補足】UDS のパスが空・NUL を含む・OS の上限バイト数を超える場合を拒否する。
// 長すぎるパスは connect 時に分かりにくいエラーになるため、事前に理由付きで弾く。
export function validateUdsPathLength(
  socketPath: string,
  platform: NodeJS.Platform = process.platform,
): { ok: true } | { ok: false; reason: string } {
  const byteLen = Buffer.byteLength(socketPath, 'utf8');
  const limit =
    platform === 'darwin' ? DARWIN_MAX_UDS_BYTES : LINUX_MAX_UDS_BYTES;
  if (byteLen === 0) {
    return { ok: false, reason: 'socket path is empty' };
  }
  if (socketPath.includes('\0')) {
    return { ok: false, reason: 'socket path contains NUL byte' };
  }
  if (byteLen > limit) {
    return {
      ok: false,
      reason: `socket path is ${byteLen} UTF-8 bytes, exceeding ${platform} sun_path limit of ${limit}`,
    };
  }
  return { ok: true };
}

/**
 * Verifies a bridge UDS endpoint without following symlinks so a repository or
 * compromised directory cannot redirect the client to an unrelated host socket.
 */
// ブリッジの UDS エンドポイントを、シンボリックリンクをたどらずに検証する。
// リポジトリや改ざんされたディレクトリが、クライアントを無関係なホスト側ソケットへ向け直せないようにするためである。
// 【補足】検査順: パス長 → 絶対パスか → lstat（存在するか）→ シンボリックリンクでないか → ソケットか。
export function validateBridgeSocketEndpoint(
  socketPath: string,
  platform: NodeJS.Platform = process.platform,
): { ok: true } | { ok: false; reason: string } {
  const len = validateUdsPathLength(socketPath, platform);
  if (!len.ok) return len;
  if (!isAbsolute(socketPath)) {
    return {
      ok: false,
      reason: `bridge socket path must be absolute: ${socketPath}`,
    };
  }
  let st: Stats;
  try {
    st = lstatSync(socketPath);
  } catch (err) {
    return {
      ok: false,
      reason: `bridge socket unavailable (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`,
    };
  }
  if (st.isSymbolicLink()) {
    return {
      ok: false,
      reason: `refusing symlinked bridge socket path: ${socketPath}`,
    };
  }
  if (!st.isSocket()) {
    return {
      ok: false,
      reason: `bridge endpoint is not a Unix domain socket: ${socketPath}`,
    };
  }
  return { ok: true };
}

// 【補足】フレームを 1 つバイト列に符号化する。例: encodeFrame('H', 'guest-exec-v1') →
// [0x48 ('H'), 0x00, 0x00, 0x00, 0x0d (長さ 13), ...'guest-exec-v1' の UTF-8 バイト]。
// ペイロードが maxFrameBytes を超えると例外を投げる（呼び出し側で捕捉して失敗結果に変える）。
export function encodeFrame(
  kind: GuestExecFrameKind,
  payload: Buffer | string = Buffer.alloc(0),
  maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES,
): Buffer {
  assertPositiveSafeInt(maxFrameBytes, 'maxFrameBytes');
  const body =
    typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  if (body.length > maxFrameBytes) {
    throw new Error(
      `guest-exec frame "${kind}" payload (${body.length} bytes) exceeds maxFrameBytes (${maxFrameBytes})`,
    );
  }
  const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
  header[0] = kind.charCodeAt(0);
  header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
}

// 【補足】受信したバイト列を少しずつ push() してフレームに分解するストリーム用デコーダー。
// ソケットのデータは任意の位置で分割されて届くので、ヘッダー 5 バイト＋ペイロードがそろうまで buf に貯める。
// 不正な種別バイト、1 フレームの上限超過、累計の上限超過はエラー文字列で返す（例外は投げない）。
// コンストラクタ引数の `private readonly` は、引数宣言と同時にフィールドを定義する TypeScript のパラメータプロパティ構文。
export class GuestExecFrameDecoder {
  private buf: Buffer = Buffer.alloc(0);
  private totalBytes = 0;

  constructor(
    private readonly maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES,
    private readonly maxTotalBytes: number = DEFAULT_MAX_OUTPUT_BYTES +
      DEFAULT_MAX_FRAME_BYTES,
  ) {
    assertPositiveSafeInt(maxFrameBytes, 'maxFrameBytes');
    assertPositiveSafeInt(maxTotalBytes, 'maxTotalBytes');
  }

  push(chunk: Buffer): { frames: GuestExecFrame[]; error?: string } {
    this.totalBytes += chunk.length;
    if (this.totalBytes > this.maxTotalBytes) {
      return {
        frames: [],
        error: `bridge stream exceeded maxTotalBytes (${this.maxTotalBytes})`,
      };
    }
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const frames: GuestExecFrame[] = [];

    while (this.buf.length >= FRAME_HEADER_BYTES) {
      const kind = String.fromCharCode(this.buf[0]!);
      if (!VALID_FRAME_KINDS.has(kind)) {
        return {
          frames,
          error: `invalid guest-exec frame kind byte 0x${this.buf[0]!.toString(16)}`,
        };
      }
      const len = this.buf.readUInt32BE(1);
      if (len > this.maxFrameBytes) {
        return {
          frames,
          error: `guest-exec frame "${kind}" length ${len} exceeds maxFrameBytes (${this.maxFrameBytes})`,
        };
      }
      const frameEnd = FRAME_HEADER_BYTES + len;
      if (this.buf.length < frameEnd) {
        break;
      }
      const payload = Buffer.from(
        this.buf.subarray(FRAME_HEADER_BYTES, frameEnd),
      );
      this.buf = this.buf.subarray(frameEnd);
      frames.push({ kind: kind as GuestExecFrameKind, payload });
    }
    return { frames };
  }

  hasTrailingBytes(): boolean {
    return this.buf.length > 0;
  }
}

// 【補足】ゲストへ送る相対パスの検証: 空・NUL・バックスラッシュ・先頭/末尾の `/`・空セグメント・`.`・`..` を拒否する。
export function validateWorkspaceRelativePath(relPath: string): boolean {
  if (!relPath || relPath.includes('\0') || relPath.includes('\\')) {
    return false;
  }
  if (relPath.startsWith('/') || relPath.endsWith('/')) {
    return false;
  }
  const segments = relPath.split('/');
  return segments.every((s) => s.length > 0 && s !== '.' && s !== '..');
}

/**
 * Packs regular workspace files by content for upload to an isolated guest.
 *
 * Security invariants (D5):
 * - Uses `lstatSync` on every entry and refuses symlinks, FIFOs, sockets, and
 *   device nodes so a PR cannot point the packer outside the worktree.
 * - Enforces file count, per-file size, and aggregate byte budgets.
 */
// 隔離されたゲストへアップロードするため、ワークスペースの通常ファイルを内容としてパックする。
// セキュリティ上の不変条件（D5）:
// - すべての項目に lstatSync を使い、シンボリックリンク、FIFO、ソケット、デバイスノードを拒否して、PR がパック処理をワークツリーの外へ向けられないようにする。
// - ファイル数、1 ファイルあたりのサイズ、合計バイト数の上限を強制する。
// 【補足】手順: (1) 上限値を検証 → (2) ルートが実ディレクトリかを lstat と realpath で確認 → (3) 再帰的に走査し、
// 各ディレクトリが realpath でルート内に収まるか確認 → (4) 各ファイルを O_NOFOLLOW で開き、fstat で再確認してから読む
// （lstat と open の間に差し替えられる TOCTOU 対策）→ (5) 読んだ後も上限を再確認。最初の違反で理由文字列を返す。
// `.git` と `node_modules` は既定で読み飛ばす（ゲスト側で install するため）。
export function packWorkspaceFiles(
  workspaceDir: string,
  opts: PackWorkspaceOptions = {},
): PackWorkspaceResult {
  const skipDirs = opts.skipDirs ?? DEFAULT_SKIP_DIRS;
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_WORKSPACE_FILES;
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_WORKSPACE_FILE_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_WORKSPACE_TOTAL_BYTES;
  try {
    assertPositiveSafeInt(maxFiles, 'maxFiles');
    assertPositiveSafeInt(maxFileBytes, 'maxFileBytes');
    assertPositiveSafeInt(maxTotalBytes, 'maxTotalBytes');
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }

  let rootStat: Stats;
  try {
    rootStat = lstatSync(workspaceDir);
  } catch (err) {
    return {
      ok: false,
      reason: `workspace directory unreadable: ${(err as Error).message}`,
    };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      ok: false,
      reason: `workspace root must be a regular directory (not a symlink): ${workspaceDir}`,
    };
  }
  let rootReal: string;
  try {
    rootReal = realpathSync(workspaceDir);
  } catch (err) {
    return {
      ok: false,
      reason: `workspace root realpath failed: ${(err as Error).message}`,
    };
  }

  const files: WorkspaceFileEntry[] = [];
  let totalBytes = 0;

  const walk = (absDir: string, relPrefix: string): string | null => {
    const dirReal = realpathSync(absDir);
    if (dirReal !== rootReal && !dirReal.startsWith(rootReal + sep)) {
      return `refusing escaped workspace directory outside root: ${relPrefix || '.'}`;
    }
    const entries = readdirSync(absDir).sort();
    for (const name of entries) {
      if (relPrefix === '' && skipDirs.has(name)) continue;
      if (skipDirs.has(name)) continue;
      const absPath = join(absDir, name);
      const relPath = relPrefix ? posix.join(relPrefix, name) : name;
      if (!validateWorkspaceRelativePath(relPath)) {
        return `disallowed workspace relative path: ${relPath}`;
      }
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) {
        return `refusing symlink in content-only workspace pack: ${relPath}`;
      }
      if (st.isDirectory()) {
        const err = walk(absPath, relPath);
        if (err) return err;
        continue;
      }
      if (!st.isFile()) {
        return `refusing non-regular file in content-only workspace pack: ${relPath}`;
      }
      if (files.length >= maxFiles) {
        return `workspace file count exceeds budget (${maxFiles})`;
      }
      if (st.size > maxFileBytes) {
        return `workspace file ${relPath} (${st.size} bytes) exceeds per-file budget (${maxFileBytes})`;
      }
      if (totalBytes + st.size > maxTotalBytes) {
        return `workspace total bytes exceeds budget (${maxTotalBytes})`;
      }
      let content: Buffer;
      const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
      const fd = openSync(absPath, openFlags);
      try {
        const fdStat = fstatSync(fd);
        if (!fdStat.isFile()) {
          return `refusing non-regular file in content-only workspace pack: ${relPath}`;
        }
        if (fdStat.size > maxFileBytes) {
          return `workspace file ${relPath} (${fdStat.size} bytes) exceeds per-file budget (${maxFileBytes})`;
        }
        if (totalBytes + fdStat.size > maxTotalBytes) {
          return `workspace total bytes exceeds budget (${maxTotalBytes})`;
        }
        content = readFileSync(fd);
      } finally {
        closeSync(fd);
      }
      if (
        content.length > maxFileBytes ||
        totalBytes + content.length > maxTotalBytes
      ) {
        return `workspace bytes grew past budget while reading ${relPath}`;
      }
      totalBytes += content.length;
      files.push({
        path: relPath,
        content,
        sha256: sha256Hex(content),
      });
    }
    return null;
  };

  try {
    const err = walk(workspaceDir, '');
    if (err) return { ok: false, reason: err };
  } catch (err) {
    return {
      ok: false,
      reason: `workspace pack failed: ${(err as Error).message}`,
    };
  }

  return { ok: true, files, totalBytes };
}

// 【補足】クライアントからゲストへ送るバイト列全体を組み立てる。
// 構成: H（ハンドシェイク）→ [ファイルごとに F（メタ情報）→ D×n（最大 maxFrameBytes ずつの内容）→ V（SHA-256）] → X（実行要求 JSON）。
// X の JSON には network（install のときだけ 'restricted'、それ以外は 'none'）や workspaceMode も入る。
// runId は省略時 `rev-` + ランダムな 12 桁の 16 進数。
export function buildOutgoingWireBuffer(
  request: GuestExecRequest,
): { ok: true; wire: Buffer; runId: string } | { ok: false; reason: string } {
  const maxFrameBytes = request.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const runId = request.runId ?? `rev-${randomBytes(6).toString('hex')}`;
  if (
    request.workspaceSessionId !== undefined &&
    !validateWorkspaceSessionId(request.workspaceSessionId)
  ) {
    return {
      ok: false,
      reason: `invalid workspaceSessionId: ${JSON.stringify(request.workspaceSessionId)}`,
    };
  }
  if (
    request.workspaceMode !== undefined &&
    !VALID_WORKSPACE_MODES.has(request.workspaceMode)
  ) {
    return {
      ok: false,
      reason: `invalid workspaceMode: ${JSON.stringify(request.workspaceMode)}`,
    };
  }
  if (request.workspaceMode === 'reuse' && !request.workspaceSessionId) {
    return {
      ok: false,
      reason: 'workspaceMode "reuse" requires workspaceSessionId',
    };
  }
  const chunks: Buffer[] = [
    encodeFrame('H', GUEST_EXEC_PROTOCOL, maxFrameBytes),
  ];

  const shouldUpload =
    request.workspaceMode !== 'reuse' && Boolean(request.workspaceDir);
  if (shouldUpload && request.workspaceDir) {
    const packed = packWorkspaceFiles(
      request.workspaceDir,
      request.packOptions,
    );
    if (!packed.ok) return packed;
    for (const file of packed.files) {
      chunks.push(
        encodeFrame(
          'F',
          JSON.stringify({
            path: file.path,
            size: file.content.length,
            sha256: file.sha256,
          }),
          maxFrameBytes,
        ),
      );
      for (let off = 0; off < file.content.length; off += maxFrameBytes) {
        chunks.push(
          encodeFrame(
            'D',
            file.content.subarray(
              off,
              Math.min(off + maxFrameBytes, file.content.length),
            ),
            maxFrameBytes,
          ),
        );
      }
      chunks.push(encodeFrame('V', file.sha256, maxFrameBytes));
    }
  }

  const execPayload = JSON.stringify({
    runId,
    command: request.command,
    workdir: request.workdir ?? '.',
    kind: request.kind,
    network: request.kind === 'install' ? 'restricted' : 'none',
    timeoutMs: Math.max(1, Math.round(request.timeoutMs)),
    env: request.env,
    ...(request.workspaceSessionId !== undefined
      ? {
          workspaceSessionId: request.workspaceSessionId,
          workspaceMode:
            request.workspaceMode ?? (shouldUpload ? 'replace' : 'reuse'),
        }
      : {}),
  });
  try {
    chunks.push(encodeFrame('X', execPayload, maxFrameBytes));
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }

  return { ok: true, wire: Buffer.concat(chunks), runId };
}

interface GuestEndPayload {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdoutSha256: string;
  stderrSha256: string;
}

// 【補足】Z フレームの JSON を厳密に検証する。exitCode は null か 0〜255 の整数、signal は null か `SIG...`、
// exitCode と signal の両方が非 null という起こり得ない組み合わせは拒否、SHA-256 は 64 桁の 16 進数。1 つでも外れれば null。
function parseEndPayload(payload: Buffer): GuestEndPayload | null {
  try {
    const parsed = JSON.parse(payload.toString('utf8')) as Record<
      string,
      unknown
    >;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const exitCode = parsed['exitCode'];
    const signal = parsed['signal'];
    const timedOut = parsed['timedOut'];
    const stdoutSha256 = parsed['stdoutSha256'];
    const stderrSha256 = parsed['stderrSha256'];
    if (
      !(
        exitCode === null ||
        (typeof exitCode === 'number' &&
          Number.isSafeInteger(exitCode) &&
          exitCode >= 0 &&
          exitCode <= 255)
      )
    ) {
      return null;
    }
    if (
      !(
        signal === null ||
        (typeof signal === 'string' && SIGNAL_NAME_RE.test(signal))
      )
    ) {
      return null;
    }
    if (exitCode !== null && signal !== null) {
      return null;
    }
    if (typeof timedOut !== 'boolean') return null;
    if (
      typeof stdoutSha256 !== 'string' ||
      !SHA256_HEX_RE.test(stdoutSha256) ||
      typeof stderrSha256 !== 'string' ||
      !SHA256_HEX_RE.test(stderrSha256)
    ) {
      return null;
    }
    return {
      exitCode,
      signal: signal as NodeJS.Signals | null,
      timedOut,
      stdoutSha256,
      stderrSha256,
    };
  } catch {
    return null;
  }
}

/**
 * Validates and interprets the complete sequence of frames returned by a guest
 * over the bridge socket. Rejects missing handshake ack, truncated streams (no
 * `Z` frame), trailing partial bytes, output overruns, and SHA-256 mismatches.
 */
// ブリッジソケット経由でゲストから返されたフレームの並び全体を検証し、解釈する。
// ハンドシェイク応答の欠落、途中で切れたストリーム（Z フレームなし）、末尾の不完全なバイト、出力の上限超過、SHA-256 の不一致を拒否する。
// 【補足】期待する並び: A（プロトコル名が一致）→ O/E を任意個 → Z。途中に R があれば拒否、Z の後にフレームがあればエラー。
// 最後に O を連結した標準出力と E を連結した標準エラーそれぞれの SHA-256 を、Z に書かれた stdoutSha256 / stderrSha256 と照合する（改ざんや欠落の検出）。
// ok が true になるのは、タイムアウトせず、シグナルなしで、終了コード 0 の場合だけ。
export function evaluateGuestResponseWire(
  wire: Buffer,
  opts: { maxFrameBytes?: number; maxOutputBytes?: number } = {},
): GuestExecResult {
  const maxFrameBytes = opts.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const decoder = new GuestExecFrameDecoder(
    maxFrameBytes,
    maxOutputBytes + maxFrameBytes * 2,
  );
  const decoded = decoder.push(wire);
  if (decoded.error) {
    return {
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      protocolError: decoded.error,
    };
  }
  if (decoder.hasTrailingBytes()) {
    return {
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      protocolError: 'truncated guest-exec frame at EOF',
    };
  }

  let acked = false;
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let outputBytes = 0;
  let endPayload: GuestEndPayload | null = null;

  for (const frame of decoded.frames) {
    if (frame.kind === 'R') {
      const reason = frame.payload.toString('utf8').trim() || 'guest refused';
      return {
        ok: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        protocolError: `guest-exec refused: ${reason}`,
      };
    }
    if (!acked) {
      if (
        frame.kind !== 'A' ||
        frame.payload.toString('utf8') !== GUEST_EXEC_PROTOCOL
      ) {
        return {
          ok: false,
          exitCode: null,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: '',
          protocolError: `expected handshake ack "${GUEST_EXEC_PROTOCOL}", got frame "${frame.kind}"`,
        };
      }
      acked = true;
      continue;
    }
    if (endPayload) {
      return {
        ok: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        protocolError: `unexpected trailing frame "${frame.kind}" after end frame`,
      };
    }
    if (frame.kind === 'O' || frame.kind === 'E') {
      outputBytes += frame.payload.length;
      if (outputBytes > maxOutputBytes) {
        return {
          ok: false,
          exitCode: null,
          signal: null,
          timedOut: false,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          protocolError: `guest output exceeded maxOutputBytes (${maxOutputBytes})`,
        };
      }
      if (frame.kind === 'O') stdoutChunks.push(frame.payload);
      else stderrChunks.push(frame.payload);
      continue;
    }
    if (frame.kind === 'Z') {
      const parsed = parseEndPayload(frame.payload);
      if (!parsed) {
        return {
          ok: false,
          exitCode: null,
          signal: null,
          timedOut: false,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          protocolError: 'malformed guest-exec end frame',
        };
      }
      endPayload = parsed;
      continue;
    }
    return {
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      stdout: Buffer.concat(stdoutChunks).toString('utf8'),
      stderr: Buffer.concat(stderrChunks).toString('utf8'),
      protocolError: `unexpected guest-exec response frame "${frame.kind}"`,
    };
  }

  const stdoutBuf = Buffer.concat(stdoutChunks);
  const stderrBuf = Buffer.concat(stderrChunks);
  const stdout = stdoutBuf.toString('utf8');
  const stderr = stderrBuf.toString('utf8');

  if (!acked || !endPayload) {
    return {
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      stdout,
      stderr,
      protocolError: !acked
        ? 'guest closed bridge before handshake ack'
        : 'guest closed bridge before end frame (truncated execution)',
    };
  }

  const actualStdoutSha = sha256Hex(stdoutBuf);
  const actualStderrSha = sha256Hex(stderrBuf);
  if (
    actualStdoutSha !== endPayload.stdoutSha256 ||
    actualStderrSha !== endPayload.stderrSha256
  ) {
    return {
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      stdout,
      stderr,
      protocolError:
        'guest-exec output digest mismatch (corrupted or forged stream)',
    };
  }

  return {
    ok:
      !endPayload.timedOut &&
      endPayload.signal === null &&
      endPayload.exitCode === 0,
    exitCode: endPayload.exitCode,
    signal: endPayload.signal,
    timedOut: endPayload.timedOut,
    stdout,
    stderr,
  };
}

/**
 * Asynchronous guest-exec client over a per-round Unix domain socket.
 */
// ラウンドごとの Unix ドメインソケット上で動く非同期の guest-exec クライアント。
// 【補足】Node.js のイベント駆動 API（net.createConnection）を Promise で包んでいる。
// - 'connect' で送信用バイト列を一括送信、'data' で受信を貯め、'end'（相手が送信を終えた）で evaluateGuestResponseWire により判定。
// - 'error' / 'close'（EOF 前の切断）/ タイマーによる期限切れは失敗として finish する。
// - finish は settled フラグで 1 回だけ resolve されるようにし、タイマー解除とソケット破棄も行う（二重解決やリソースリークの防止）。
// Java でいえば CompletableFuture を手動で complete する形に近い。
export async function executeViaGuestBridge(
  socketPath: string,
  request: GuestExecRequest,
): Promise<GuestExecResult> {
  const endpointCheck = validateBridgeSocketEndpoint(socketPath);
  if (!endpointCheck.ok) {
    return {
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      protocolError: endpointCheck.reason,
    };
  }

  const built = buildOutgoingWireBuffer(request);
  if (!built.ok) {
    return {
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      protocolError: built.reason,
    };
  }

  const maxFrameBytes = request.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const maxOutputBytes = request.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const maxWireBytes = maxOutputBytes + maxFrameBytes * 2;
  const deadlineMs = Math.max(1, Math.round(request.timeoutMs));

  return new Promise<GuestExecResult>((resolvePromise) => {
    const received: Buffer[] = [];
    let totalReceived = 0;
    let settled = false;
    let exceeded = false;

    const finish = (res: GuestExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolvePromise(res);
    };

    const socket = createConnection({ path: socketPath });
    const timer = setTimeout(() => {
      finish({
        ok: false,
        exitCode: null,
        signal: 'SIGKILL',
        timedOut: true,
        stdout: '',
        stderr: '',
        protocolError: `guest-exec bridge timed out after ${deadlineMs}ms`,
      });
    }, deadlineMs);

    socket.on('connect', () => {
      socket.write(built.wire);
    });

    socket.on('data', (chunk: Buffer) => {
      totalReceived += chunk.length;
      if (totalReceived > maxWireBytes) {
        exceeded = true;
        finish({
          ok: false,
          exitCode: null,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: '',
          protocolError: `bridge stream exceeded maxTotalBytes (${maxWireBytes})`,
        });
        return;
      }
      received.push(chunk);
    });

    socket.on('error', (err) => {
      finish({
        ok: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        stdout: '',
        stderr: '',
        protocolError: `guest-exec bridge socket error: ${err.message}`,
      });
    });

    socket.on('end', () => {
      if (exceeded) return;
      finish(
        evaluateGuestResponseWire(Buffer.concat(received), {
          maxFrameBytes,
          maxOutputBytes,
        }),
      );
    });

    socket.on('close', () => {
      if (settled) return;
      finish({
        ok: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        stdout: '',
        stderr: '',
        protocolError: 'guest-exec bridge closed unexpectedly before EOF',
      });
    });
  });
}

// Minimal raw byte pump for synchronous CLI callers (`build-test`,
// `test-efficacy`, `test-delta`). Contains zero protocol semantics — all frame
// decoding, digest verification, and truncation checks run in the parent.
// 同期的な CLI の呼び出し元（build-test、test-efficacy、test-delta）のための最小限の生バイト中継スクリプト。
// プロトコルの意味は一切持たず、フレームの復号、ダイジェスト検証、途中切れの確認はすべて親プロセスで行う。
// 【補足】このスクリプトは子プロセス（`node --input-type=module -e <script> <socketPath> <maxWire>`）として起動される。
// 標準入力で受け取ったバイト列を UDS へ送り、UDS から受け取ったバイト列を標準出力へそのまま流す。
// 受信が maxWire を超えたら終了コード 2、ソケットエラーは 3。stdout.write が false を返したら（バッファが満杯）
// ソケットを pause し、'drain' で resume するバックプレッシャー制御をしている。
// 文字列（テンプレートリテラル）なので、中にコメントを書くとスクリプトの内容が変わる点に注意。
const RAW_UDS_PUMP_SCRIPT = `
import { createConnection } from 'node:net';
const [socketPath, maxWireRaw] = process.argv.slice(1);
const maxWire = Number(maxWireRaw);
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const outgoing = Buffer.concat(chunks);
let total = 0;
const s = createConnection({ path: socketPath });
s.on('connect', () => s.write(outgoing));
s.on('data', (d) => {
  total += d.length;
  if (total > maxWire) {
    process.stderr.write('bridge stream exceeded maxTotalBytes');
    s.destroy();
    process.exitCode = 2;
    process.stdout.end();
    return;
  }
  if (!process.stdout.write(d)) {
    s.pause();
    process.stdout.once('drain', () => s.resume());
  }
});
s.on('error', (e) => {
  process.stderr.write(String(e?.message || e));
  process.exitCode = 3;
  process.stdout.end();
});
s.on('end', () => {
  process.stdout.end();
});
`;

/**
 * Synchronous guest-exec adapter for `build-test`, `test-efficacy`, and
 * `test-delta`. Runs the raw UDS byte pump in a bounded child process so
 * `spawnSync` timeout semantics apply cleanly without duplicating protocol
 * verification logic.
 */
// build-test、test-efficacy、test-delta 向けの同期版 guest-exec アダプター。
// 生の UDS バイト中継を上限付きの子プロセスで動かすので、プロトコル検証ロジックを重複させずに spawnSync のタイムアウトの意味をそのまま適用できる。
// 【補足】Node.js にはソケットを同期的に読み書きする API がないため、子プロセス＋spawnSync で「同期呼び出し」を実現している。
// タイムアウトは SIGKILL で子を殺し、ETIMEDOUT または（status null かつ SIGKILL）を timedOut として扱う。
export function executeViaGuestBridgeSync(
  socketPath: string,
  request: GuestExecRequest,
): GuestExecResult {
  const endpointCheck = validateBridgeSocketEndpoint(socketPath);
  if (!endpointCheck.ok) {
    return {
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      protocolError: endpointCheck.reason,
    };
  }

  const built = buildOutgoingWireBuffer(request);
  if (!built.ok) {
    return {
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      protocolError: built.reason,
    };
  }

  const maxFrameBytes = request.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const maxOutputBytes = request.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const maxWireBytes = maxOutputBytes + maxFrameBytes * 2;
  const deadlineMs = Math.max(1, Math.round(request.timeoutMs));

  const r = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      RAW_UDS_PUMP_SCRIPT,
      socketPath,
      String(maxWireBytes),
    ],
    {
      input: built.wire,
      maxBuffer: maxWireBytes + 65_536,
      timeout: deadlineMs,
      killSignal: 'SIGKILL',
    },
  );

  const errCode = (r.error as NodeJS.ErrnoException | undefined)?.code;
  if (
    errCode === 'ETIMEDOUT' ||
    (r.status === null && r.signal === 'SIGKILL')
  ) {
    return {
      ok: false,
      exitCode: null,
      signal: 'SIGKILL',
      timedOut: true,
      stdout: '',
      stderr: '',
      protocolError: `guest-exec bridge timed out after ${deadlineMs}ms`,
    };
  }

  if (r.error) {
    return {
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      protocolError: `guest-exec bridge spawn failed: ${r.error.message}`,
    };
  }

  if (r.status !== 0) {
    const errMsg =
      (Buffer.isBuffer(r.stderr)
        ? r.stderr.toString('utf8')
        : String(r.stderr ?? '')
      ).trim() || `bridge pump exited ${String(r.status)}`;
    return {
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      protocolError: errMsg,
    };
  }

  const wire = Buffer.isBuffer(r.stdout)
    ? r.stdout
    : Buffer.from(String(r.stdout ?? ''), 'utf8');
  return evaluateGuestResponseWire(wire, { maxFrameBytes, maxOutputBytes });
}

function defaultSleepMs(ms: number): void {
  if (ms <= 0) return;
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function readPidFromFile(
  pidFile: string,
): { ok: true; pid: number } | { ok: false; reason: string } {
  let st: Stats;
  try {
    st = lstatSync(pidFile);
  } catch (err) {
    return {
      ok: false,
      reason: `pid file unreadable (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`,
    };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      ok: false,
      reason: `refusing non-regular or symlinked pid file: ${pidFile}`,
    };
  }
  const raw = readFileSync(pidFile, 'utf8').trim();
  if (!/^[1-9][0-9]*$/.test(raw)) {
    return {
      ok: false,
      reason: `invalid pid in ${pidFile}: ${JSON.stringify(raw)}`,
    };
  }
  const pid = Number(raw);
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    return { ok: false, reason: `disallowed pid ${pid}` };
  }
  return { ok: true, pid };
}

interface ProcessIdentity {
  alive: boolean;
  state: string;
  /** Basenames of the executable itself (`comm`, `argv[0]`, and Linux `/proc/<pid>/exe`) — never `argv[1..]`. */
  // 実行ファイル自体のベース名（comm、argv[0]、Linux の /proc/<pid>/exe）。argv[1..] は決して含めない。
  executableNames: string[];
}

function normalizeExeBasename(raw: string): string | null {
  // Linux `/proc/<pid>/exe` appends this suffix after a binary is unlinked or
  // replaced. It describes the inode's deleted name, not a different program.
  // Linux の /proc/<pid>/exe は、バイナリが削除または置き換えられた後にこの接尾辞（" (deleted)"）を付ける。
  // それは inode の削除された名前を表すもので、別のプログラムではない。
  // 【補足】先頭の `-` も除去する（ログインシェルなどは argv[0] が `-bash` のようになるため）。小文字化して比較しやすくする。
  const trimmed = raw
    .trim()
    .replace(/\s+\(deleted\)$/, '')
    .replace(/^-+/, '');
  if (!trimmed) return null;
  const base = basename(trimmed).toLowerCase();
  return base || null;
}

// 【補足】ps コマンドで PID の状態と実行ファイル名を調べる。戻り値: null = ps 自体が使えない、
// alive=false = 存在しない（またはゾンビ）、alive=true = 実行中（executableNames に候補名）。
// psSpawn を引数で受け取るのはテストでモックに差し替えるため。
function inspectProcessIdentity(
  pid: number,
  psSpawn: typeof spawnSync,
): ProcessIdentity | null {
  const commProbe = psSpawn('ps', ['-p', String(pid), '-o', 'state=,comm='], {
    encoding: 'utf8',
    timeout: 5_000,
  });
  if (commProbe.error) return null;
  if (commProbe.status !== 0) {
    return { alive: false, state: '', executableNames: [] };
  }
  const line = String(commProbe.stdout ?? '').trim();
  if (!line) {
    return { alive: false, state: '', executableNames: [] };
  }
  const match = /^(\S+)\s+(.+)$/.exec(line);
  const state = match?.[1] ?? '';
  const commRaw = match?.[2] ?? '';
  // Zombie ('Z') and dead ('X') processes are no longer executing.
  // ゾンビ（'Z'）と終了済み（'X'）のプロセスはもう実行されていない。
  const firstState = state[0]?.toUpperCase() ?? '';
  if (firstState === 'Z' || firstState === 'X') {
    return { alive: false, state, executableNames: [] };
  }

  const names = new Set<string>();
  const commBase = normalizeExeBasename(commRaw);
  if (commBase) names.add(commBase);

  // Also inspect argv[0] only (first whitespace-delimited token, never argv[1..]).
  // argv[0] だけも調べる（空白区切りの最初のトークン。argv[1..] は決して見ない）。
  const argsProbe = psSpawn('ps', ['-p', String(pid), '-o', 'args='], {
    encoding: 'utf8',
    timeout: 5_000,
  });
  if (!argsProbe.error && argsProbe.status === 0) {
    const argv0 =
      String(argsProbe.stdout ?? '')
        .trim()
        .split(/\s+/)[0] ?? '';
    const argv0Base = normalizeExeBasename(argv0);
    if (argv0Base) names.add(argv0Base);
  }

  // On Linux, also read the kernel's `/proc/<pid>/exe` target when readable.
  // Linux では、読めればカーネルの /proc/<pid>/exe のリンク先も読む。
  if (process.platform === 'linux') {
    try {
      const exeBase = normalizeExeBasename(readlinkSync(`/proc/${pid}/exe`));
      if (exeBase) names.add(exeBase);
    } catch {
      // Unreadable or non-procfs environment; fall back to `comm` + `argv[0]`.
      // 読めない、または procfs のない環境。comm と argv[0] だけで判定する。
    }
  }

  return { alive: true, state, executableNames: [...names] };
}

function executableIdentityMatches(
  executableNames: readonly string[],
  expectedExeTokens: readonly string[],
): boolean {
  for (const rawToken of expectedExeTokens) {
    const token = normalizeExeBasename(rawToken);
    if (!token) continue;
    for (const exe of executableNames) {
      if (exe === token) return true;
      // Linux TASK_COMM_LEN truncates `comm` to 15 bytes.
      // Linux の TASK_COMM_LEN により comm は 15 バイトに切り詰められる。
      if (token.length > 15 && exe === token.slice(0, 15)) return true;
    }
  }
  return false;
}

export interface GuestSessionCloseResult {
  ok: boolean;
  /** Why cleanup could not be verified; surfaced in `executionBoundary.note`. */
  // 後片付けを確認できなかった理由。executionBoundary.note に表示される。
  reason?: string;
}

/**
 * Closes a guest workspace session, requiring a complete session-bound ACK.
 *
 * The close handshake carries its own protocol token so a peer still speaking
 * the previous bare-session-id contract fails at the handshake with an explicit
 * skew reason, instead of silently degrading every teardown claim. Command
 * execution keeps `guest-exec-v1`; only cleanup is versioned here.
 */
// ゲストのワークスペースセッションを閉じる。セッションに結び付いた完全な ACK を必須とする。
// 終了用ハンドシェイクは独自のプロトコルトークンを持つので、以前の「セッション ID だけ」の取り決めを話す相手は、
// すべての後片付けの報告を黙って格下げする代わりに、ハンドシェイクの時点で明示的なバージョン差異の理由とともに失敗する。
// コマンド実行は guest-exec-v1 のままで、ここでバージョン付けしているのは後片付けだけである。
// 【補足】成功条件: 応答が [A（同じプロトコル名）, Z] のちょうど 2 フレームで、Z の JSON の runId・workspaceSessionId・
// sessionSha256 が今回の要求と一致し、exitCode 0・signal null・timedOut false であること。
// 相手が R（拒否）を返したときだけ、旧トークン guest-exec-v1 で 1 回だけ再試行する。
export function closeGuestSessionSync(
  socketPath: string,
  workspaceSessionId: string,
  timeoutMs: number = 5_000,
): GuestSessionCloseResult {
  const fail = (reason: string): GuestSessionCloseResult => ({
    ok: false,
    reason,
  });
  if (!validateWorkspaceSessionId(workspaceSessionId)) {
    return fail(
      `invalid workspaceSessionId: ${JSON.stringify(workspaceSessionId)}`,
    );
  }
  const endpoint = validateBridgeSocketEndpoint(socketPath);
  if (!endpoint.ok) return fail(endpoint.reason);
  const runId = `close-${randomBytes(6).toString('hex')}`;
  const closePayload = JSON.stringify({
    runId,
    workspaceSessionId,
    sessionSha256: sha256Hex(workspaceSessionId),
  });
  const attempt = (
    protocol: string,
  ): GuestSessionCloseResult & { refused?: boolean } => {
    const wire = Buffer.concat([
      encodeFrame('H', protocol),
      encodeFrame('C', closePayload),
    ]);
    const r = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        RAW_UDS_PUMP_SCRIPT,
        socketPath,
        String(DEFAULT_MAX_FRAME_BYTES),
      ],
      {
        input: wire,
        maxBuffer: DEFAULT_MAX_FRAME_BYTES + 65_536,
        timeout: Math.max(1, Math.round(timeoutMs)),
        killSignal: 'SIGKILL',
      },
    );
    if (r.error || r.status !== 0) {
      return fail(
        `guest close exchange did not complete: ${r.error?.message ?? `pump exited ${String(r.status)}`}`,
      );
    }
    const wireOut = Buffer.isBuffer(r.stdout)
      ? r.stdout
      : Buffer.from(String(r.stdout ?? ''), 'utf8');
    const decoder = new GuestExecFrameDecoder();
    const decoded = decoder.push(wireOut);
    if (decoded.error || decoder.hasTrailingBytes()) {
      return fail(decoded.error ?? 'truncated guest close acknowledgment');
    }
    const frames = decoded.frames;
    if (frames[0]?.kind === 'R') {
      return {
        ok: false,
        reason: `guest peer refused the "${protocol}" close handshake`,
        refused: true,
      };
    }
    const ackProtocol = frames[0]?.payload.toString('utf8');
    if (frames[0]?.kind === 'A' && ackProtocol !== protocol) {
      return fail(
        `guest peer protocol skew: close requires "${protocol}", peer answered "${ackProtocol ?? ''}" — upgrade the guest collector`,
      );
    }
    if (
      frames.length !== 2 ||
      frames[0]?.kind !== 'A' ||
      frames[1]?.kind !== 'Z'
    ) {
      return fail('guest peer returned no complete session-bound close ACK');
    }
    try {
      const ack = JSON.parse(frames[1].payload.toString('utf8')) as {
        runId?: unknown;
        workspaceSessionId?: unknown;
        sessionSha256?: unknown;
        exitCode?: unknown;
        signal?: unknown;
        timedOut?: unknown;
      };
      const bound =
        ack.runId === runId &&
        ack.workspaceSessionId === workspaceSessionId &&
        ack.sessionSha256 === sha256Hex(workspaceSessionId) &&
        ack.exitCode === 0 &&
        ack.signal === null &&
        ack.timedOut === false;
      return bound
        ? { ok: true }
        : fail('guest close ACK is not bound to this session and run');
    } catch {
      return fail('malformed guest close ACK payload');
    }
  };

  const first = attempt(GUEST_EXEC_CLOSE_PROTOCOL);
  if (first.ok || !first.refused) return first;
  // A collector updated to the JSON `C` contract may still validate `H` against
  // the base token. Retry once there so upgrading the CLI does not strand every
  // session on an otherwise-compatible peer.
  // JSON 形式の C の取り決めに更新済みの収集側（collector）でも、H は基本トークンで検証している場合がある。
  // そこで基本トークンで 1 回だけ再試行し、CLI を更新しただけで、それ以外は互換性のある相手上の全セッションが取り残されることがないようにする。
  const second = attempt(GUEST_EXEC_PROTOCOL);
  if (second.ok) return second;
  return fail(
    `guest peer protocol skew: refused "${GUEST_EXEC_CLOSE_PROTOCOL}" and its "${GUEST_EXEC_PROTOCOL}" close ACK was unusable (${second.reason ?? 'unknown'}) — upgrade the guest collector`,
  );
}

/**
 * Verifies executable identity of a VMM/bridge worker PID and terminates it
 * cleanly (`SIGTERM` -> bounded wait -> `SIGKILL` -> confirmed absence).
 * Matches ONLY executable names (`comm`, `argv[0]`, Linux `/proc/<pid>/exe`),
 * never arbitrary command-line arguments.
 */
// VMM / ブリッジのワーカー PID の実行ファイルを確認し、きれいに終了させる
// （SIGTERM → 上限付きの待機 → SIGKILL → 不在の確認）。
// 照合するのは実行ファイル名（comm、argv[0]、Linux の /proc/<pid>/exe）だけで、任意のコマンドライン引数は決して見ない。
// 【補足】PID の再利用で無関係なプロセスを殺さないよう、expectedExeTokens（例: firecracker）と実行ファイル名が一致しなければ
// シグナルを送らずに 'failed' を返す。自プロセスの PID、1 以下の PID、トークンが空の場合も拒否する。
// 戻り値 status: 'clean' = 終了を確認、'failed' = 確認できない（detail に理由）。
export function reapVmWorker(opts: VmWorkerReapOptions): VmWorkerReapResult {
  const psSpawn = opts.psSpawn ?? spawnSync;
  const signalProcess =
    opts.signalProcess ?? ((pid, sig) => process.kill(pid, sig));
  const sleep = opts.sleepMs ?? defaultSleepMs;
  const killWaitMs = opts.killWaitMs ?? 1500;

  let pid = opts.pid;
  if (pid === undefined && opts.pidFile) {
    const parsed = readPidFromFile(opts.pidFile);
    if (!parsed.ok) {
      return { status: 'failed', detail: parsed.reason };
    }
    pid = parsed.pid;
  }
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1) {
    return {
      status: 'failed',
      detail: 'no valid worker pid or pidFile provided for VMM teardown',
    };
  }
  if (pid === process.pid) {
    return {
      status: 'failed',
      pid,
      detail: `refusing to signal current host process pid ${pid}`,
    };
  }
  if (opts.expectedExeTokens.length === 0) {
    return {
      status: 'failed',
      pid,
      detail: 'refusing to signal worker pid without expectedExeTokens',
    };
  }

  const initial = inspectProcessIdentity(pid, psSpawn);
  if (initial === null) {
    return {
      status: 'failed',
      pid,
      detail: `unable to inspect worker pid ${pid} via ps`,
    };
  }
  if (!initial.alive) {
    return { status: 'clean', pid };
  }

  if (
    !executableIdentityMatches(initial.executableNames, opts.expectedExeTokens)
  ) {
    return {
      status: 'failed',
      pid,
      detail: `worker pid ${pid} executable identity mismatch (observed: ${JSON.stringify(initial.executableNames)}); refusing to kill unrelated process`,
    };
  }

  const sendSignal = (sig: NodeJS.Signals): boolean => {
    try {
      signalProcess(pid, sig);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
        return true;
      }
      return false;
    }
  };

  const waitUntilGone = (budgetMs: number): boolean => {
    const deadline = Date.now() + budgetMs;
    while (true) {
      const check = inspectProcessIdentity(pid, psSpawn);
      if (check && !check.alive) return true;
      if (Date.now() >= deadline) return false;
      sleep(Math.min(50, Math.max(1, deadline - Date.now())));
    }
  };

  sendSignal('SIGTERM');
  if (waitUntilGone(killWaitMs)) {
    return { status: 'clean', pid };
  }

  sendSignal('SIGKILL');
  if (waitUntilGone(1000)) {
    return { status: 'clean', pid };
  }

  return {
    status: 'failed',
    pid,
    detail: `worker pid ${pid} remained alive after SIGTERM and SIGKILL`,
  };
}
