/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-workspace-upload.ts（SSH ランタイムのワークスペースへのファイル
// アップロードを、検証付き・原子的・冪等に行う実装）を、managed-runtime-bootstrap.ts の
// executeSshBootstrap() 経由でプロセス内から呼び出して検証する単体テスト。
// アップロードごとに状態ディレクトリへ受領記録（receipt.json）を残し、同じ uploadId の再送は再実行せず
// 同じ結果を返す。主な観点:
//   - セッションスコープの固定と、別セッションからの再送拒否
//   - バイナリ/Unicode パスの保持、サイズ上限、壊れた/非正規の要求の事前拒否
//   - 並行アップロード時に宛先が一度だけ公開され、途中状態が見えないこと
//   - 既存ファイルの上書き禁止、予約パス・シンボリックリンク・ルート差し替えの拒否
//   - 書き込みプロセスがクラッシュした場合の回復（プロセス不在が確実なときだけ）と墓標化
// process.kill をモックすることで「元のプロセスが存在しない（ESRCH）/判定不能（EPERM）」を再現している。

import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeSshBootstrap } from './managed-runtime-bootstrap.js';
import { pinHostMachineId } from './managed-runtime-bootstrap.test-helper.js';
import {
  MAX_WORKSPACE_UPLOAD_BYTES,
  type SessionWorkspaceFileScope,
} from './managed-workspace-files.js';
import {
  workspaceUploadRequest,
  type WorkspaceUploadMetadata,
  type WorkspaceUploadResult,
} from './managed-workspace-upload.js';

describe('Managed Workspace upload receipts and filesystem', () => {
  let temporary: string;
  let root: string;
  let stateDirectory: string;
  let identity: { device: string; inode: string };

  // 【補足】各テストの準備: ホストのマシン ID を固定（pinHostMachineId）し、一時ディレクトリに
  // ワークスペース（root）と所有者専用の状態ディレクトリ（stateDirectory）を作り、root の同一性を記録する。
  beforeEach(async () => {
    pinHostMachineId();
    temporary = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-upload-test-')),
    );
    root = path.join(temporary, 'workspace');
    stateDirectory = path.join(temporary, 'private');
    await fs.mkdir(root);
    await fs.mkdir(stateDirectory, { mode: 0o700 });
    const stat = await fs.stat(root, { bigint: true });
    identity = { device: String(stat.dev), inode: String(stat.ino) };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(temporary, { recursive: true, force: true });
  });

  // 【補足】アップロードのメタデータ（新しい uploadId、相対パス、サイズ、SHA-256）を作る。
  function metadata(
    bytes: Buffer,
    relative = 'file.bin',
  ): WorkspaceUploadMetadata {
    return {
      uploadId: randomUUID(),
      path: relative,
      sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  }

  // 【補足】executeSshBootstrap を probe 操作で呼び、files に upload（bytes 指定時、base64 データ付き）
  // または upload-status（bytes 省略時）を載せる。sessionFileScope は指定時だけキーごと含める
  // （条件付きスプレッド）。結果の files 部分を返す。
  async function request(
    info: WorkspaceUploadMetadata,
    bytes?: Buffer,
    cwdRelative = '.',
    sessionFileScope?: SessionWorkspaceFileScope,
  ) {
    const result = await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'probe',
      nodeId: 'node-a',
      root,
      stateDirectory,
      allowedRoots: [temporary],
      localRootIdentity: identity,
      cwdRelative,
      ...(sessionFileScope ? { sessionFileScope } : {}),
      files: {
        protocolVersion: 1,
        operation: bytes === undefined ? 'upload-status' : 'upload',
        ...info,
        ...(bytes === undefined ? {} : { data: bytes.toString('base64') }),
      },
    });
    return result['files'] as WorkspaceUploadResult;
  }

  // 【補足】uploadId ごとの受領記録ディレクトリ。テストでは receipt.json を消して「確定前にクラッシュした」
  // 状態を作るのに使う。
  const receiptDirectory = (info: WorkspaceUploadMetadata) =>
    path.join(stateDirectory, 'workspace-uploads', info.uploadId);

  // 【補足】セッション専用 worktree へのアップロードの検証:
  //   1. スコープ証明なしでは内部 worktree への書き込みを拒否、ありなら completed
  //   2. 同じスコープでの upload-status は completed、sessionId が違うと upload_conflict（受領記録に
  //      セッションの身元が固定されている）
  //   3. worktree を差し替えると新規アップロードは ssh_runtime_file_changed で失敗し、何も作られない
  //   4. 受領記録を消し、差し替え後の worktree に同名の一時ファイルを置いても、それは別物として
  //      扱われ削除されない（他者のファイルを誤って回復処理しない）
  it('freezes the Session identity in upload receipts and refuses replay into another Session', async () => {
    const cwd = '.qwen-managed-worktrees/owned';
    await fs.mkdir(path.join(root, cwd), { recursive: true });
    const stat = await fs.stat(path.join(root, cwd), { bigint: true });
    const scope: SessionWorkspaceFileScope = {
      sessionId: 'session-a',
      contextDigest: `sha256:${'a'.repeat(64)}`,
      worktreeId: 'owned',
      worktreeRevision: 2,
      cwdRelative: cwd,
      worktreeRootIdentity: {
        device: String(stat.dev),
        inode: String(stat.ino),
      },
    };
    const bytes = Buffer.from('session upload');
    const info = metadata(bytes);
    await expect(request(info, bytes, cwd)).rejects.toThrow();
    expect(await request(info, bytes, cwd, scope)).toMatchObject({
      state: 'completed',
    });
    expect(await fs.readFile(path.join(root, cwd, info.path))).toEqual(bytes);
    expect(await request(info, undefined, cwd, scope)).toMatchObject({
      state: 'completed',
    });
    await expect(
      request(info, undefined, cwd, { ...scope, sessionId: 'session-b' }),
    ).rejects.toMatchObject({ code: 'ssh_runtime_file_upload_conflict' });
    await fs.rename(path.join(root, cwd), path.join(root, 'moved'));
    await fs.mkdir(path.join(root, cwd));
    expect(
      await request(metadata(bytes, 'new.bin'), bytes, cwd, scope),
    ).toMatchObject({
      state: 'failed',
      code: 'ssh_runtime_file_changed',
    });
    expect(await fs.readdir(path.join(root, cwd))).toEqual([]);
    await fs.unlink(path.join(receiptDirectory(info), 'receipt.json'));
    const temporary = path.join(
      root,
      cwd,
      `.qwen-managed-upload-${info.uploadId}.tmp`,
    );
    await fs.writeFile(temporary, 'belongs to replacement');
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('absent'), { code: 'ESRCH' });
    });
    await expect(request(info, undefined, cwd, scope)).rejects.toMatchObject({
      code: 'ssh_runtime_file_changed',
    });
    expect(await fs.readFile(temporary, 'utf8')).toBe('belongs to replacement');
  });

  // 【補足】任意バイト列と Unicode ファイル名、cwd 相対の配置が保たれ、作成ファイルの権限が 0o600 で、
  // query 応答に maxUploadBytes（アップロード上限）が含まれることを検証。
  it('preserves binary bytes, Unicode paths and cwd and advertises its size limit', async () => {
    await fs.mkdir(path.join(root, 'working', 'nested'), { recursive: true });
    const bytes = Buffer.from([0, 255, 128, 10, 1]);
    const info = metadata(bytes, 'nested/你好.bin');
    expect(await request(info, bytes, 'working')).toEqual({
      protocolVersion: 1,
      ...info,
      state: 'completed',
    });
    const filename = path.join(root, 'working', info.path);
    expect(await fs.readFile(filename)).toEqual(bytes);
    expect((await fs.stat(filename)).mode & 0o777).toBe(0o600);
    expect(await fs.readdir(path.dirname(filename))).toEqual(['你好.bin']);
    const listing = await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'probe',
      nodeId: 'node-a',
      root,
      stateDirectory,
      allowedRoots: [temporary],
      localRootIdentity: identity,
      cwdRelative: 'working',
      files: { protocolVersion: 1, operation: 'query' },
    });
    expect(listing['files']).toMatchObject({
      maxUploadBytes: MAX_WORKSPACE_UPLOAD_BYTES,
    });
  });

  // 【補足】境界値: 0 バイトと上限ちょうど（8 MiB）のアップロードが成功し、内容が一致すること。
  it.each([0, MAX_WORKSPACE_UPLOAD_BYTES])(
    'supports %i exact bytes',
    async (size) => {
      const bytes = Buffer.alloc(size, 0xff);
      const info = metadata(bytes);
      expect(await request(info, bytes)).toMatchObject({ state: 'completed' });
      expect(
        (await fs.readFile(path.join(root, info.path))).equals(bytes),
      ).toBe(true);
    },
  );

  // 【補足】上限超過のサイズ申告、ハッシュ不一致、不正な uploadId（パス区切りを含む）、非正規な base64
  // （'AB==' は 1 バイトを表すがパディング前のビットが 0 でない非正規形）、upload-status にデータ付き、
  // をいずれも受領記録（claim）を作る前に拒否し、状態ディレクトリにもワークスペースにも何も残らないこと。
  it('refuses oversized, corrupt and noncanonical payloads before creating a claim', async () => {
    const bytes = Buffer.from('payload');
    const info = metadata(bytes);
    await expect(
      request({ ...info, sizeBytes: MAX_WORKSPACE_UPLOAD_BYTES + 1 }, bytes),
    ).rejects.toThrow();
    await expect(
      request({ ...info, sha256: '0'.repeat(64) }, bytes),
    ).rejects.toThrow();
    await expect(
      request({ ...info, uploadId: '../not-an-id' }, bytes),
    ).rejects.toThrow();
    const oneByte = metadata(Buffer.from([0]));
    expect(() =>
      workspaceUploadRequest({
        protocolVersion: 1,
        operation: 'upload',
        ...oneByte,
        data: 'AB==',
      }),
    ).toThrow();
    expect(() =>
      workspaceUploadRequest({
        protocolVersion: 1,
        operation: 'upload-status',
        ...oneByte,
        data: '',
      }),
    ).toThrow();
    expect(await fs.readdir(stateDirectory)).toEqual([]);
    expect(await fs.readdir(root)).toEqual([]);
  });

  // 【補足】冪等性: 同じ uploadId の upload-status や再 upload は、宛先ファイルを消した後でも
  // 再実行せずに記録済みの結果を返す（ファイルは再作成されない）。内容が違う（path 変更）要求は upload_conflict。
  it('reconciles repeated IDs without executing again and rejects a changed request', async () => {
    const bytes = Buffer.from('original');
    const info = metadata(bytes);
    const completed = await request(info, bytes);
    expect(await request(info)).toEqual(completed);
    await fs.unlink(path.join(root, info.path));
    expect(await request(info, bytes)).toEqual(completed);
    await expect(
      request({ ...info, path: 'different' }, bytes),
    ).rejects.toMatchObject({ code: 'ssh_runtime_file_upload_conflict' });
    expect(await fs.readdir(root)).toEqual([]);
  });

  // 【補足】同じアップロードを 8 本同時に送っても、各応答は completed か pending のどちらかで、
  // 最終的に completed となり、宛先には完全な内容のファイル 1 つだけが存在する（一時ファイルが残らない）。
  it('claims concurrent repeats once and never exposes a partial destination', async () => {
    const bytes = Buffer.alloc(256 * 1024, 0x97);
    const info = metadata(bytes);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => request(info, bytes)),
    );
    expect(
      results.every((result) =>
        ['completed', 'pending'].includes(result.state),
      ),
    ).toBe(true);
    expect(await request(info)).toMatchObject({ state: 'completed' });
    expect(await fs.readFile(path.join(root, info.path))).toEqual(bytes);
    expect(await fs.readdir(root)).toEqual([info.path]);
  });

  // 【補足】宛先に既存ファイルがあれば上書きも「file (1).bin」のような自動採番もせず、
  // ssh_runtime_file_exists で失敗として確定する（再問い合わせでも同じ結果）。
  it('refuses occupied paths without overwrite or automatic numbering', async () => {
    const bytes = Buffer.from('new');
    const info = metadata(bytes);
    await fs.writeFile(path.join(root, info.path), 'original');
    const result = await request(info, bytes);
    expect(result).toMatchObject({
      state: 'failed',
      code: 'ssh_runtime_file_exists',
    });
    expect(await request(info)).toEqual(result);
    expect(await fs.readFile(path.join(root, info.path), 'utf8')).toBe(
      'original',
    );
    expect(await fs.readdir(root)).toEqual([info.path]);
  });

  // 【補足】異なる uploadId・異なる内容で同じパスへ同時にアップロードすると、片方だけが completed、
  // もう片方は failed になり、公開されたファイルの内容は completed 側のハッシュと一致する（混ざらない）。
  it('publishes only one destination under concurrent different uploads', async () => {
    const first = Buffer.from('first');
    const second = Buffer.from('second');
    const results = await Promise.all([
      request(metadata(first), first),
      request(metadata(second), second),
    ]);
    expect(results.map((result) => result.state).sort()).toEqual([
      'completed',
      'failed',
    ]);
    const completed = results.find((result) => result.state === 'completed')!;
    const actual = await fs.readFile(path.join(root, completed.path));
    expect(createHash('sha256').update(actual).digest('hex')).toBe(
      completed.sha256,
    );
    expect(await fs.readdir(root)).toEqual([completed.path]);
  });

  // 【補足】ワークスペース外・絶対パス・.git・内部管理ファイル/ディレクトリ・不正な区切り・'.' への
  // アップロードは例外で拒否し、何も作らない。
  it.each([
    '../escape',
    '/absolute',
    '.git/config',
    '.qwen-managed-storage.json',
    '.qwen-child-workspaces/file',
    'a//b',
    'a\\b',
    '.',
  ])('rejects reserved or invalid path %s', async (relative) => {
    const bytes = Buffer.from('file');
    await expect(request(metadata(bytes, relative), bytes)).rejects.toThrow();
    expect(await fs.readdir(root)).toEqual([]);
  });

  // 【補足】シンボリックリンクを経由した親ディレクトリ、シンボリックリンクそのものの宛先、存在しない
  // ディレクトリへのアップロードは failed になり、リンク先（ワークスペース外）のファイルは変更されない。
  it('refuses symlink destinations, symlink ancestors and absent directories', async () => {
    const outside = path.join(temporary, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'original'), 'original');
    await fs.symlink(outside, path.join(root, 'alias'));
    await fs.symlink(path.join(outside, 'original'), path.join(root, 'link'));
    const bytes = Buffer.from('new');
    for (const relative of ['alias/new', 'link', 'absent/new']) {
      expect(await request(metadata(bytes, relative), bytes)).toMatchObject({
        state: 'failed',
      });
    }
    expect(await fs.readdir(outside)).toEqual(['original']);
    expect(await fs.readFile(path.join(outside, 'original'), 'utf8')).toBe(
      'original',
    );
    expect((await fs.readdir(root)).sort()).toEqual(['alias', 'link']);
  });

  // 【補足】ルートの同一性（inode）が記録と異なる場合は failed になり、ファイルを作らない。
  it('fails a changed root identity without creating a file', async () => {
    identity = { ...identity, inode: '0' };
    const bytes = Buffer.from('file');
    expect(await request(metadata(bytes), bytes)).toMatchObject({
      state: 'failed',
    });
    expect(await fs.readdir(root)).toEqual([]);
  });

  // 【補足】未開始の uploadId に upload-status を送ると not_started の失敗として墓標化され、その後に
  // 遅れて届いた upload も同じ失敗を返し、ファイルは作られない。
  it('tombstones an unstarted operation before a delayed mutation arrives', async () => {
    const bytes = Buffer.from('late');
    const info = metadata(bytes);
    const result = await request(info);
    expect(result).toMatchObject({
      state: 'failed',
      code: 'ssh_runtime_file_upload_not_started',
    });
    expect(await request(info, bytes)).toEqual(result);
    expect(await fs.readdir(root)).toEqual([]);
  });

  // 【補足】登録済み SSH ストレージ（register-storage でマーカーを登録）の検証:
  //   1. アップロードを完了させてから root ディレクトリを差し替える
  //   2. 既に確定した uploadId の upload-status は、状態ディレクトリの受領記録から同じ結果を返せる
  //   3. 一方で新しいファイルシステムアクセス（query、新規 upload-status/upload）は拒否・失敗となり、
  //      差し替え後の root には何も書かれない（フェンシング）
  it('returns private terminal receipts after registered SSH storage changes while fencing new filesystem access', async () => {
    const probe = await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'probe',
      nodeId: 'node-a',
      root,
      stateDirectory,
      allowedRoots: [temporary],
    });
    const sshIdentity = probe['identity'] as Record<string, unknown>;
    const marker = {
      ...sshIdentity,
      version: 2,
      tenantId: 'tenant-a',
      storageId: 'storage-a',
      registrationId: randomUUID(),
    };
    await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'register-storage',
      nodeId: 'node-a',
      stateDirectory,
      identity: sshIdentity,
      marker,
    });
    const send = async (files: Record<string, unknown>) =>
      (
        await executeSshBootstrap({
          protocolVersion: 1,
          operation: 'probe',
          nodeId: 'node-a',
          root,
          stateDirectory,
          allowedRoots: [temporary],
          cwdRelative: '.',
          identity: sshIdentity,
          marker,
          files: { protocolVersion: 1, ...files },
        })
      )['files'];
    const bytes = Buffer.from('original');
    const info = metadata(bytes);
    const result = await send({
      ...info,
      operation: 'upload',
      data: bytes.toString('base64'),
    });
    expect(result).toMatchObject({ state: 'completed' });
    await fs.rename(root, `${root}-original`);
    await fs.mkdir(root);
    expect(await send({ ...info, operation: 'upload-status' })).toEqual(result);
    await expect(send({ operation: 'query' })).rejects.toThrow();
    expect(
      await send({ ...metadata(bytes), operation: 'upload-status' }),
    ).toMatchObject({
      state: 'failed',
      code: 'ssh_runtime_file_upload_not_started',
    });
    expect(
      await send({
        ...metadata(bytes),
        operation: 'upload',
        data: bytes.toString('base64'),
      }),
    ).toMatchObject({ state: 'failed' });
    expect(await fs.readdir(root)).toEqual([]);
  });

  // 【補足】受領記録が無く一時ファイルが残っている（書き込み途中に見える）場合、元のプロセスが生存
  // している、または生存確認が EPERM で判定不能なら pending のままにし、一時ファイルにも手を付けない。
  it('keeps a live or unverified original process pending and leaves its temporary file', async () => {
    const bytes = Buffer.from('original');
    const info = metadata(bytes);
    await request(info, bytes);
    await fs.unlink(path.join(receiptDirectory(info), 'receipt.json'));
    const temp = path.join(root, `.qwen-managed-upload-${info.uploadId}.tmp`);
    await fs.writeFile(temp, 'in progress');
    expect(await request(info)).toMatchObject({ state: 'pending' });
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('unknown'), { code: 'EPERM' });
    });
    expect(await request(info)).toMatchObject({ state: 'pending' });
    expect(await fs.readFile(temp, 'utf8')).toBe('in progress');
  });

  // 【補足】元のプロセスの不在が確実（ESRCH）な場合のみ回復処理を行う。宛先が期待内容と一致すれば
  // completed、異なれば failed で確定し、どちらでも一時ファイルは片付けられ、宛先の内容は変更されない。
  // 再 upload しても同じ確定結果を返す。
  it.each([true, false])(
    'reconciles only after definite process absence with matching destination %s',
    async (matching) => {
      const bytes = Buffer.from('original');
      const info = metadata(bytes);
      await request(info, bytes);
      await fs.unlink(path.join(receiptDirectory(info), 'receipt.json'));
      if (!matching)
        await fs.writeFile(path.join(root, info.path), 'different');
      const temp = path.join(root, `.qwen-managed-upload-${info.uploadId}.tmp`);
      await fs.writeFile(temp, 'leftover');
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('absent'), { code: 'ESRCH' });
      });
      const result = await request(info);
      expect(result.state).toBe(matching ? 'completed' : 'failed');
      expect(await fs.readdir(root)).toEqual([info.path]);
      expect(await request(info, bytes)).toEqual(result);
      expect(await fs.readFile(path.join(root, info.path), 'utf8')).toBe(
        matching ? 'original' : 'different',
      );
    },
  );

  // 【補足】一時ファイルの削除が失敗（EACCES）した場合、後片付けが不確実なので確定の受領記録を
  // 書かずに例外を返し、その後の upload-status は pending になることを検証。
  it('leaves an uncertain cleanup without a terminal receipt', async () => {
    const bytes = Buffer.from('original');
    const info = metadata(bytes);
    const unlink = fs.unlink.bind(fs);
    vi.spyOn(fs, 'unlink').mockImplementation(async (filename) => {
      if (
        String(filename).endsWith(`.qwen-managed-upload-${info.uploadId}.tmp`)
      )
        throw Object.assign(new Error('cannot clean'), { code: 'EACCES' });
      return unlink(filename);
    });
    await expect(request(info, bytes)).rejects.toThrow('cannot clean');
    await expect(
      fs.stat(path.join(receiptDirectory(info), 'receipt.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await request(info)).toMatchObject({ state: 'pending' });
  });

  // 【補足】宛先への公開前に中断された（宛先が無く一時ファイルだけ残る）場合、元プロセス不在なら
  // 一時ファイルを公開せずに削除し、upload_incomplete の失敗として確定する。再 upload でも再実行しない。
  it('cleans an interrupted prepublication temporary file without executing it', async () => {
    const bytes = Buffer.from('original');
    const info = metadata(bytes);
    await request(info, bytes);
    await fs.unlink(path.join(receiptDirectory(info), 'receipt.json'));
    await fs.unlink(path.join(root, info.path));
    await fs.writeFile(
      path.join(root, `.qwen-managed-upload-${info.uploadId}.tmp`),
      bytes,
    );
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('absent'), { code: 'ESRCH' });
    });
    const result = await request(info);
    expect(result).toMatchObject({
      state: 'failed',
      code: 'ssh_runtime_file_upload_incomplete',
    });
    expect(await fs.readdir(root)).toEqual([]);
    expect(await request(info, bytes)).toEqual(result);
    expect(await fs.readdir(root)).toEqual([]);
  });
});
