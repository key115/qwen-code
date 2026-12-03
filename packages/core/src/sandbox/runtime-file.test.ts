/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: runtime-file.ts（Edit / WriteFile ツールの書き込み先振り分け）のテスト。
// サンドボックス設定が無ければ通常の FileSystemService で書き、あればサンドボックス内のファイルワーカー
// （writeSandboxFile）に依頼する、という分岐と、その際のバイト列エンコード・楽観的ロック用バージョンの受け渡しを確認する。
// 後半は実際の WriteFileTool / EditTool を通した結合寄りのテストで、ツール経由でも
// 「失敗時にホスト側へ書かない」「読んだ時点のバージョンで比較する」ことを保証する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import { FileReadCache } from '../services/fileReadCache.js';
import { WriteFileTool } from '../tools/write-file.js';
import { EditTool } from '../tools/edit.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { captureRuntimeFileVersion, writeRuntimeFile } from './runtime-file.js';
import { writeSandboxFile } from './file-worker-client.js';
import { getSandboxFileVersion } from './file-version.js';

// 【補足】モックの意図: writeSandboxFile は実際にサンドボックスを起動しないよう空のモックにし、渡された要求を検査する。
// telemetry のロガーはツール実行時に呼ばれるが、テストでは不要な副作用（送信・初期化）を避けるため無効化する。
vi.mock('./file-worker-client.js', () => ({ writeSandboxFile: vi.fn() }));
vi.mock('../telemetry/loggers.js', () => ({ logFileOperation: vi.fn() }));

describe('runtime file mutation routing', () => {
  let root: string;
  let service: StandardFileSystemService;
  let cache: FileReadCache;
  let config: Config;
  const trackEdit = vi.fn();
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(writeSandboxFile).mockReset();
    trackEdit.mockReset();
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-file-')),
    );
    // 【補足】一時ディレクトリは realpathSync で実パスにしておく（macOS の /var→/private/var のようなシンボリックリンクで
    // ワークスペース内判定がずれないようにするため）。Config はツールが使うメソッドだけを持つ偽オブジェクトを
    // `as unknown as Config` で型を無理やり合わせて渡している（本物の Config は初期化が重いため）。
    // getShellExecutionSandbox が値を返す＝サンドボックス有効（workspace-write、ネットワーク遮断）の状態がデフォルト。
    service = new StandardFileSystemService();
    cache = new FileReadCache();
    config = {
      storage: new Storage(root),
      getPlansDir: () => path.join(root, 'plans'),
      getWorkspaceContext: () => createMockWorkspaceContext(root),
      getShellExecutionSandbox: () => ({
        workspace: root,
        installation: '/installation',
        state: '/state',
        filesystem: 'workspace-write',
        network: 'closed',
      }),
      getTargetDir: () => root,
      getProjectRoot: () => root,
      getFileSystemService: () => service,
      getFileReadCache: () => cache,
      getFileReadCacheDisabled: () => false,
      getFileHistoryService: () => ({ trackEdit }),
      getDefaultFileEncoding: () => 'utf-8',
      getDebugMode: () => false,
      isRecordArtifactEnabled: () => false,
    } as unknown as Config;
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  // 【補足】サンドボックス無効（getShellExecutionSandbox が undefined）のときは、バージョン記録も行わず（undefined）、
  // 受け取った params をそのまま FileSystemService.writeTextFile に渡すこと。
  // toolWriteOrigin（どのツールからの書き込みかという出所情報 = provenance）も失われずに渡ることを確認する。
  it('retains the ordinary delegated filesystem and provenance without policy', async () => {
    vi.spyOn(config, 'getShellExecutionSandbox').mockReturnValue(undefined);
    const write = vi.spyOn(service, 'writeTextFile').mockResolvedValue({});
    const params = {
      path: path.join(root, 'a'),
      content: 'text',
      toolWriteOrigin: 'edit' as const,
    };
    expect(captureRuntimeFileVersion(config, params.path)).toBeUndefined();
    await writeRuntimeFile(
      config,
      params,
      undefined,
      new AbortController().signal,
    );
    expect(write).toHaveBeenCalledWith(params);
    expect(writeSandboxFile).not.toHaveBeenCalled();
  });

  // 【補足】サンドボックス有効時、元ファイルの形式情報（_meta: BOM 付き・改行 CRLF）に従って
  // 文字列をバイト列へ変換してからワーカーに渡すこと（'\ufeff' が BOM、'\n' は '\r\n' に変換）。
  // ワーカーは受け取ったバイトをそのまま書くので、変換はホスト側で済ませておく必要がある。
  // また、ホスト側では一切書き込まない（ファイルが作られない）ことも確認する。
  it('encodes BOM/CRLF bytes for the worker without a host write', async () => {
    const write = vi.spyOn(service, 'writeTextFile');
    await writeRuntimeFile(
      config,
      {
        path: path.join(root, 'a'),
        content: '世界\nline',
        _meta: { bom: true, lineEnding: 'crlf' },
      },
      null,
      new AbortController().signal,
    );
    expect(vi.mocked(writeSandboxFile).mock.calls[0][1].content).toEqual(
      Buffer.from('\ufeff世界\r\nline'),
    );
    expect(write).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, 'a'))).toBe(false);
  });

  // 【補足】ワーカーが失敗した場合（サンドボックスが使えない等）:
  // - ツールの結果はエラーになる
  // - ワーカーへの依頼は 1 回だけ（自動リトライしない）
  // - 存在しないファイルへの新規作成なので expected は null
  // - ホスト側の通常書き込みにフォールバックしない、親ディレクトリもホスト側で作らない
  // フォールバックするとサンドボックスの書き込み制限を迂回できてしまうため、失敗はそのまま失敗とする。
  // EditTool で old_string が空文字なのは「新規ファイル作成」を意味する。
  it.each(['write', 'edit'] as const)(
    'does not create host directories or retry a failed %s',
    async (kind) => {
      const file = path.join(root, 'absent', 'nested', 'file');
      const write = vi.spyOn(service, 'writeTextFile');
      vi.mocked(writeSandboxFile).mockRejectedValue(
        new Error('backend unavailable'),
      );
      const tool =
        kind === 'write'
          ? new WriteFileTool(config).build({
              file_path: file,
              content: 'created',
            })
          : new EditTool(config).build({
              file_path: file,
              old_string: '',
              new_string: 'created',
            });
      const result = await tool.execute(new AbortController().signal);
      expect(result.error).toBeDefined();
      expect(writeSandboxFile).toHaveBeenCalledTimes(1);
      expect(vi.mocked(writeSandboxFile).mock.calls[0][1].expected).toBeNull();
      expect(write).not.toHaveBeenCalled();
      expect(fs.existsSync(path.dirname(file))).toBe(false);
    },
  );

  // 【補足】ツールがファイルを読んだ「直後」に外部から書き換えられた状況を再現する（readTextFile をラップして、
  // 読んだ直後に 'external content' を書き込む）。このとき:
  // - ワーカーへ渡す expected は「読む前に記録したバージョン」であること（読んだ後に取り直すと変更を見逃す）
  // - ワーカーが ESTALE を返すと、ツールのエラー種別が FILE_CHANGED_SINCE_READ になる（LLM に再読込を促す）
  // - 外部の変更内容が上書きされずに残る
  // 読み取りキャッシュを無効化しているのは、キャッシュを通らず必ず readTextFile が呼ばれるようにするため。
  it.each(['write', 'edit'] as const)(
    'keeps the pre-read version across %s preparation',
    async (kind) => {
      const file = path.join(root, 'file');
      fs.writeFileSync(file, 'original');
      const expected = getSandboxFileVersion(file);
      vi.spyOn(config, 'getFileReadCacheDisabled').mockReturnValue(true);
      const read = service.readTextFile.bind(service);
      vi.spyOn(service, 'readTextFile').mockImplementation(async (params) => {
        const text = await read(params);
        fs.writeFileSync(file, 'external content');
        return text;
      });
      vi.mocked(writeSandboxFile).mockRejectedValue(
        Object.assign(new Error('stale'), { code: 'ESTALE' }),
      );
      const tool =
        kind === 'write'
          ? new WriteFileTool(config).build({ file_path: file, content: 'new' })
          : new EditTool(config).build({
              file_path: file,
              old_string: 'original',
              new_string: 'new',
            });
      const result = await tool.execute(new AbortController().signal);
      expect(result.error?.type).toBe(ToolErrorType.FILE_CHANGED_SINCE_READ);
      expect(vi.mocked(writeSandboxFile).mock.calls[0][1].expected).toEqual(
        expected,
      );
      expect(fs.readFileSync(file, 'utf8')).toBe('external content');
    },
  );
});
