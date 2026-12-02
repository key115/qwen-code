/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SSH ランタイム（マネージドワークスペース）上のファイル読み取り・一覧検索を、
// パストラバーサルやシンボリックリンク差し替え（TOCTOU 競合）に耐える形で実装する。
// - workspaceFilePath(): 相対パスの字句検査
// - sessionWorkspaceFileScope(): セッション専用 worktree のスコープ検証
// - workspaceFileDirectories(): ディレクトリを 1 段ずつ辿り、各段の同一性（dev/ino/birthtime）を記録・再検証する
// - readWorkspaceFiles(): 'read'（小さなテキストファイル読み取り）と 'query'（ファイル名検索）の 2 操作
// 主な利用元: packages/cli/src/serve/managed-runtime-bootstrap.ts、managed-workspace-upload.ts。
import { createHash } from 'node:crypto';
import { constants, promises as fs, type BigIntStats } from 'node:fs';
import path from 'node:path';

// 【補足】アップロード可能な最大サイズ（8MiB）。query の応答にも maxUploadBytes として含める。
export const MAX_WORKSPACE_UPLOAD_BYTES = 8 * 1024 * 1024;

// 【補足】ファイル操作の拒否を表す例外。メッセージは常に同じ汎用文にして内部情報を漏らさず、
// 機械可読な理由は code（例: ssh_runtime_file_invalid_path）で返す。
export class WorkspaceFileError extends Error {
  constructor(readonly code: string) {
    super('Workspace file request is unavailable.');
  }
}

// 【補足】戻り値型 `never` は「必ず例外を投げて戻らない」ことを表す。これにより呼び出し後の
// コードでは TypeScript が条件を満たした前提で型を絞り込める。
function refuse(code = 'unavailable'): never {
  throw new WorkspaceFileError(`ssh_runtime_file_${code}`);
}

// 【補足】ワークスペース相対パスを検査して返す（'.' はルート）。拒否条件: 文字列でない、1024 文字超、
// バックスラッシュ・制御文字（\p{Cc}）・孤立サロゲート（\p{Cs}）を含む、空/`.`/`..` セグメント、
// `.git`、子ワークスペース用ディレクトリ、`.qwen-managed-` で始まる内部管理用の名前。
export function workspaceFilePath(value: unknown): string {
  if (value === '.') return '.';
  if (
    typeof value !== 'string' ||
    value.length > 1024 ||
    /[\\\p{Cc}\p{Cs}]/u.test(value) ||
    value
      .split('/')
      .some(
        (part) =>
          !part ||
          part === '.' ||
          part === '..' ||
          part === '.git' ||
          part === '.qwen-child-workspaces' ||
          part.startsWith('.qwen-managed-'),
      )
  )
    refuse('invalid_path');
  return value;
}

// 【補足】セッション専用 worktree（`.qwen-managed-worktrees/<worktreeId>`）に操作を限定するためのスコープ。
// worktreeRootIdentity は worktree ルートの device/inode（10 進文字列）で、差し替え検知に使う。
export interface SessionWorkspaceFileScope {
  sessionId: string;
  contextDigest: string;
  worktreeId: string;
  worktreeRevision: number;
  cwdRelative: string;
  worktreeRootIdentity: { device: string; inode: string };
}

// Only the trusted local Java-to-Node stdin protocol carries this scope.
// このスコープを運ぶのは、信頼されたローカルの Java→Node 間 stdin プロトコルだけである。
// 【補足】未指定（undefined）ならスコープなしで undefined を返す。指定時は 6 キーちょうどであること、
// 各値の形式、引数 cwdRelative との一致、cwdRelative が当該 worktree 配下であることを検証する。
export function sessionWorkspaceFileScope(
  value: unknown,
  cwdRelative: unknown,
): SessionWorkspaceFileScope | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    refuse('invalid_request');
  const scope = value as Record<string, unknown>;
  const keys = [
    'sessionId',
    'contextDigest',
    'worktreeId',
    'worktreeRevision',
    'cwdRelative',
    'worktreeRootIdentity',
  ];
  if (
    Object.keys(scope).length !== keys.length ||
    keys.some((key) => !(key in scope)) ||
    typeof scope['sessionId'] !== 'string' ||
    !/^[A-Za-z0-9._:-]{1,128}$/.test(scope['sessionId']) ||
    typeof scope['contextDigest'] !== 'string' ||
    !/^sha256:[a-f0-9]{64}$/.test(scope['contextDigest']) ||
    typeof scope['worktreeId'] !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(scope['worktreeId']) ||
    !Number.isSafeInteger(scope['worktreeRevision']) ||
    Number(scope['worktreeRevision']) < 1 ||
    typeof cwdRelative !== 'string' ||
    scope['cwdRelative'] !== cwdRelative
  )
    refuse('invalid_request');
  const prefix = `.qwen-managed-worktrees/${scope['worktreeId']}`;
  if (cwdRelative !== prefix && !cwdRelative.startsWith(`${prefix}/`))
    refuse('invalid_path');
  workspaceFilePath(cwdRelative.slice(prefix.length + 1) || '.');
  const identity = scope['worktreeRootIdentity'];
  if (!identity || typeof identity !== 'object' || Array.isArray(identity))
    refuse('invalid_request');
  const fields = identity as Record<string, unknown>;
  if (
    Object.keys(fields).length !== 2 ||
    !['device', 'inode'].every(
      (key) => typeof fields[key] === 'string' && /^\d+$/.test(fields[key]),
    )
  )
    refuse('invalid_request');
  return scope as unknown as SessionWorkspaceFileScope;
}

// 【補足】ファイルの「指紋」。dev/ino/作成時刻/サイズ/更新時刻/変更時刻を連結したもので、
// 読み取りの前後で一致しなければ途中で書き換え・差し替えがあったとみなす。
// `{ bigint: true }` の stat はナノ秒精度の時刻（mtimeNs 等）を BigInt で得られる。
function signature(stat: BigIntStats): string {
  return [
    stat.dev,
    stat.ino,
    stat.birthtimeNs,
    stat.size,
    stat.mtimeNs,
    stat.ctimeNs,
  ].join(':');
}

// 【補足】安全なディレクトリ解決器を作る。戻り値:
// - base: cwd に対応する実ディレクトリ
// - directory(relative): cwd 基準の相対ディレクトリを 1 段ずつ辿って実パスを返す
// - verify(): これまで辿った全ディレクトリが今も同じ実体か再検証する
// 各段で lstat により「ディレクトリであること」「realpath と一致（＝シンボリックリンクを含まない）」を確認し、
// ルートは期待 device/inode、worktree ルートはスコープの device/inode と照合する。
// anchors に各パスの同一性（dev:ino:birthtime）を記録し、途中で別物に差し替わっていれば 'changed' で拒否する。
export async function workspaceFileDirectories(
  root: string,
  cwdRelative: string,
  expected: { device: string; inode: string },
  sessionScope?: SessionWorkspaceFileScope,
) {
  const scope = sessionWorkspaceFileScope(sessionScope, cwdRelative);
  const cwd = scope?.cwdRelative ?? workspaceFilePath(cwdRelative);
  const worktreeRoot = scope
    ? path.join(root, '.qwen-managed-worktrees', scope.worktreeId)
    : undefined;
  const anchors = new Map<string, string>();
  async function directory(relative: string): Promise<string> {
    const segments = relative === '.' ? [] : relative.split('/');
    let current = root;
    for (const segment of ['', ...segments]) {
      if (segment) current = path.join(current, segment);
      const stat = await fs.lstat(current, { bigint: true });
      if (!stat.isDirectory() || (await fs.realpath(current)) !== current)
        refuse();
      if (
        current === root &&
        (String(stat.dev) !== expected.device ||
          String(stat.ino) !== expected.inode)
      )
        refuse();
      if (
        scope &&
        current === worktreeRoot &&
        (String(stat.dev) !== scope.worktreeRootIdentity.device ||
          String(stat.ino) !== scope.worktreeRootIdentity.inode)
      )
        refuse('changed');
      const prior = anchors.get(current);
      const identity = [stat.dev, stat.ino, stat.birthtimeNs].join(':');
      if (prior && prior !== identity) refuse('changed');
      anchors.set(current, identity);
    }
    return current;
  }
  async function verify() {
    for (const [name, identity] of anchors) {
      const stat = await fs.lstat(name, { bigint: true });
      if (
        !stat.isDirectory() ||
        (await fs.realpath(name)) !== name ||
        [stat.dev, stat.ino, stat.birthtimeNs].join(':') !== identity
      )
        refuse('changed');
    }
  }
  const base = await directory(cwd);
  const rooted = (relative: string) =>
    cwd === '.' ? relative : relative === '.' ? cwd : `${cwd}/${relative}`;
  return {
    base,
    directory: (relative: string) => directory(rooted(relative)),
    verify,
  };
}

// 【補足】ファイル操作要求を処理する（protocolVersion 1 のみ）。
// ■ operation 'read': 1〜24KiB の通常ファイルを O_NOFOLLOW（シンボリックリンクを開かない）・
//   O_NONBLOCK（FIFO 等で固まらない）で開き、読み取り前後とパス側の指紋が一致すること、
//   厳格な UTF-8（fatal: true）で NUL を含まないことを確認して、テキストと sha256 を返す。
//   応答 JSON が 48KiB を超える場合は too_large。
// ■ operation 'query': directory 以下を幅優先（BFS）で走査し、相対パスに query を含む（大小無視）ファイルを返す。
//   query が空なら直下の一覧のみ。上限: 走査 4096 件、2 秒、50 件、応答 24KiB、深さ 32。
//   上限に達したら truncated=true。最後に verify() で走査中にディレクトリが差し替わっていないか確認する。
export async function readWorkspaceFiles(
  root: string,
  cwdRelative: string,
  value: unknown,
  expected: { device: string; inode: string },
  sessionScope?: SessionWorkspaceFileScope,
): Promise<Record<string, unknown>> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    refuse('invalid_request');
  const request = value as Record<string, unknown>;
  if (request['protocolVersion'] !== 1) refuse('unsupported');
  const { base, directory, verify } = await workspaceFileDirectories(
    root,
    cwdRelative,
    expected,
    sessionScope,
  );
  if (request['operation'] === 'read') {
    const relative = workspaceFilePath(request['path']);
    if (relative === '.') refuse('invalid_path');
    const parent = path.posix.dirname(relative);
    await directory(parent);
    const filename = path.join(base, relative);
    const handle = await fs.open(
      filename,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || before.size === 0n || before.size > 24n * 1024n)
        refuse('unsupported_content');
      const bytes = Buffer.alloc(24 * 1024 + 1);
      let size = 0;
      while (size < bytes.length) {
        const read = await handle.read(bytes, size, bytes.length - size, size);
        if (!read.bytesRead) break;
        size += read.bytesRead;
      }
      if (
        BigInt(size) !== before.size ||
        signature(before) !== signature(await handle.stat({ bigint: true })) ||
        signature(before) !==
          signature(await fs.lstat(filename, { bigint: true }))
      )
        refuse('changed');
      let text: string;
      try {
        text = new TextDecoder('utf-8', {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes.subarray(0, size));
      } catch {
        return refuse('unsupported_content');
      }
      if (!text || text.includes('\0')) refuse('unsupported_content');
      await verify();
      const result = {
        protocolVersion: 1,
        path: relative,
        name: path.posix.basename(relative),
        mimeType: 'text/plain',
        text,
        byteLength: size,
        sha256: createHash('sha256')
          .update(bytes.subarray(0, size))
          .digest('hex'),
      };
      if (Buffer.byteLength(JSON.stringify(result)) > 48 * 1024)
        refuse('too_large');
      return result;
    } finally {
      await handle.close();
    }
  }
  if (request['operation'] !== 'query') refuse('invalid_request');
  const relative = workspaceFilePath(request['directory'] ?? '.');
  const query = request['query'] ?? '';
  if (
    typeof query !== 'string' ||
    query.length > 256 ||
    /[\p{Cc}\p{Cs}]/u.test(query)
  )
    refuse('invalid_request');
  const entries: Array<{
    path: string;
    name: string;
    kind: 'file' | 'directory';
  }> = [];
  let scanned = 0;
  let truncated = false;
  const deadline = Date.now() + 2000;
  const queue = [{ relative, depth: 0 }];
  while (queue.length) {
    const next = queue.shift()!;
    const dir = await directory(next.relative);
    const stream = await fs.opendir(dir);
    for await (const entry of stream) {
      if (++scanned > 4096 || Date.now() > deadline || entries.length >= 50) {
        truncated = true;
        break;
      }
      const name =
        next.relative === '.' ? entry.name : `${next.relative}/${entry.name}`;
      try {
        workspaceFilePath(name);
      } catch {
        continue;
      }
      if (!entry.isFile() && !entry.isDirectory()) continue;
      if (query && entry.isDirectory()) {
        if (next.depth < 32)
          queue.push({ relative: name, depth: next.depth + 1 });
        else truncated = true;
      }
      if (
        query &&
        (entry.isDirectory() ||
          !name.toLowerCase().includes(query.toLowerCase()))
      )
        continue;
      const item = {
        path: name,
        name: entry.name,
        kind: entry.isDirectory() ? ('directory' as const) : ('file' as const),
      };
      if (Buffer.byteLength(JSON.stringify([...entries, item])) > 24 * 1024) {
        truncated = true;
        break;
      }
      entries.push(item);
    }
    if (scanned > 4096 || Date.now() > deadline || entries.length >= 50) {
      truncated = true;
      break;
    }
  }
  await verify();
  return {
    protocolVersion: 1,
    directory: relative,
    entries,
    truncated,
    maxUploadBytes: MAX_WORKSPACE_UPLOAD_BYTES,
  };
}
