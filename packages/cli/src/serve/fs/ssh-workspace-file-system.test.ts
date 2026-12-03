/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// 【補足】このファイルの役割: ssh-workspace-file-system.ts（SSH 接続先のリモートディレクトリを
// ワークスペースとして扱うファイルシステム境界）の単体テスト。実際の SSH 接続は行わず、
// core の SshWorkspaceClient をモックに差し替えて、次を検証する:
//   1. ローカル側のパス表現（/local/anchor 配下）とリモートパス（/srv/project 配下）の相互変換
//   2. ワークスペース外への脱出・未信頼ワークスペースへの書き込みを SSH 通信の *前に* 拒否すること
//   3. テキストのメタ情報（BOM、改行コード CRLF/LF、ハッシュ）の保持と、部分読み込みの正直な報告
//   4. 失敗時の監査イベント（fs.denied）が 1 回だけ正しい pathHash で出ること
//   5. リモートのエラーコードを FsError の kind / HTTP ステータスへ対応付けること
//   6. ランタイム（接続世代）が閉じたら、通信中の結果でも破棄すること
//
// 【補足】モックの仕組み: vi.mock() はファイル先頭に巻き上げ（hoist）られて import より先に
// 実行されるため、モック内で使う関数は vi.hoisted() で同じく先に作っておく必要がある
// （AGENTS.md の「CLI テストでは vi.hoisted() を使う」という注意点）。ここでは元モジュールの
// 中身（SshWorkspaceError など）はそのまま残し、SshWorkspaceClient クラスだけを request/dispose が
// 共有モック関数のクラスに置き換えている。request(operation, params, signal) がリモート操作の
// 呼び出し口で、テストごとに mockResolvedValue / mockRejectedValue で応答を仕込む。
const { request, dispose } = vi.hoisted(() => ({
  request: vi.fn(),
  dispose: vi.fn(),
}));
vi.mock(
  '@qwen-code/qwen-code-core/services/ssh-workspace.js',
  async (original) => ({
    ...(await original<
      typeof import('@qwen-code/qwen-code-core/services/ssh-workspace.js')
    >()),
    SshWorkspaceClient: class {
      request = request;
      dispose = dispose;
    },
  }),
);
import { SshWorkspaceError } from '@qwen-code/qwen-code-core/services/ssh-workspace.js';
import { createSshWorkspaceFileSystemFactory } from './ssh-workspace-file-system.js';
import { MAX_READ_BYTES } from './policy.js';

describe('SSH workspace filesystem boundary', () => {
  // 【補足】emit は監査イベントの送り先（イベントバス）のモック。発行された fs.access / fs.denied を検査する。
  const emit = vi.fn();
  // 【補足】ファクトリーを作り、リクエスト単位の境界（forRequest）を返す共通準備。
  // - cwd: クライアントに見せるローカル側のアンカー（実在しなくてよい。ローカル I/O はしない）
  // - connection.directory: リモート側の実ディレクトリ
  // - trusted: ワークスペースが信頼済みか（false なら書き込み系を拒否）
  // - generationGuard.assertOpen: ランタイムの世代がまだ有効かを確認するフック。閉じていれば例外を投げる
  function setup(trusted = true, assertOpen: () => void = vi.fn()) {
    return createSshWorkspaceFileSystemFactory({
      cwd: '/local/anchor',
      connection: { host: 'host', directory: '/srv/project' },
      trusted,
      generationGuard: { assertOpen },
      emit,
    }).forRequest({ route: 'test', sessionId: 'session' });
  }
  // 【補足】モックの状態をテストごとに初期化する。mockReset は仕込んだ応答も消し、mockClear は呼び出し履歴だけ消す。
  beforeEach(() => {
    request.mockReset();
    dispose.mockClear();
    emit.mockClear();
  });

  // 【補足】相対パス・リモートの絶対パス・ローカルアンカー配下の絶対パスの 3 通りの書き方が、
  // すべて同じローカル表現に解決され、同じリモートパスへの read 要求になることを確認する。
  // 成功時に fs.access が出ること、操作ごとにクライアントを破棄（dispose）していることも検証。
  it('maps local aliases and remote paths to the same remote file without local IO', async () => {
    const fs = setup();
    request.mockResolvedValue({
      content: 'remote\n',
      sizeBytes: 7,
      hash: 'sha256:abc',
    });
    for (const input of [
      'src/a.ts',
      '/srv/project/src/a.ts',
      '/local/anchor/src/a.ts',
    ]) {
      const p = await fs.resolve(input, 'read');
      expect(p).toBe(path.join('/local/anchor', 'src', 'a.ts'));
      expect((await fs.readText(p)).content).toBe('remote\n');
      expect(request).toHaveBeenLastCalledWith(
        'read',
        { path: '/srv/project/src/a.ts' },
        expect.any(AbortSignal),
      );
    }
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'fs.access',
        data: expect.objectContaining({ sessionId: 'session', route: 'test' }),
      }),
    );
    expect(dispose).toHaveBeenCalledTimes(3);
  });

  // 【補足】脱出（../escape、/etc/passwd）、未信頼ワークスペースへの書き込み、閉じたランタイムは
  // すべて resolve の段階で拒否され、SSH には一切要求が飛ばない（request が呼ばれない）ことを確認する。
  // 無駄な接続や、拒否すべき要求がリモートに届くことを防ぐため。
  it('rejects escapes, untrusted and removed runtimes before contacting SSH', async () => {
    await expect(setup().resolve('../escape', 'write')).rejects.toMatchObject({
      kind: 'path_outside_workspace',
    });
    await expect(setup().resolve('/etc/passwd', 'read')).rejects.toMatchObject({
      kind: 'path_outside_workspace',
    });
    await expect(setup(false).resolve('a', 'write')).rejects.toMatchObject({
      kind: 'untrusted_workspace',
    });
    await expect(
      setup(true, () => {
        throw new Error('closed');
      }).resolve('a', 'read'),
    ).rejects.toThrow('closed');
    expect(request).not.toHaveBeenCalled();
  });

  // 【補足】行範囲指定（line/limit）で一部だけ読んだ場合でも、hash はファイル全体のものを返し
  // （後の条件付き書き込みで使うため）、BOM・CRLF のメタ情報と truncated/hasMore で
  // 「一部しか返していない」ことを正直に示すことを検証する。BOM（\ufeff）は content からは除かれる。
  // 後半は、上限超のファイルは丸読みなら file_too_large、maxBytes 指定なら先頭だけ返すことの確認。
  it('keeps full-file hashes with BOM metadata and reports partial text honestly', async () => {
    const fs = setup();
    const p = await fs.resolve('a', 'read');
    request.mockResolvedValue({
      content: '\ufeffone\r\ntwo\r\n',
      sizeBytes: 13,
      hash: 'sha256:whole',
    });
    expect(await fs.readText(p, { line: 1, limit: 1 })).toEqual({
      content: 'one\r',
      meta: {
        encoding: 'utf-8',
        bom: true,
        lineEnding: 'crlf',
        sizeBytes: 13,
        hash: 'sha256:whole',
        truncated: true,
        hasMore: true,
        originalLineCount: 2,
      },
    });
    request.mockResolvedValue({
      content: 'x'.repeat(MAX_READ_BYTES + 1),
      sizeBytes: MAX_READ_BYTES + 1,
      hash: 'sha256:big',
    });
    await expect(fs.readText(p)).rejects.toMatchObject({
      kind: 'file_too_large',
    });
    expect((await fs.readText(p, { maxBytes: 5 })).content).toBe('xxxxx');
  });

  // 【補足】SSH 側ではなくローカル側の入力検証（不正なカーソル、line=0、上限超の maxBytes、
  // 置換対象が見つからない・ハッシュ不一致・複数一致、未対応エンコーディング）で失敗した場合も、
  // 公開境界で fs.denied がちょうど 1 件、正しい errorKind・intent・pathHash で記録されることを
  // 表駆動（cases 配列）で検証する。監査漏れや二重記録を防ぐため。
  it('audits local read and write validation failures at the public boundary', async () => {
    const fs = setup();
    const p = await fs.resolve('a', 'write');
    request.mockResolvedValue({
      content: 'one one',
      sizeBytes: 7,
      hash: 'sha256:whole',
    });
    const cases = [
      {
        run: () => fs.readText(p, { cursor: 'invalid' }),
        kind: 'parse_error',
        intent: 'read',
      },
      {
        run: () => fs.readText(p, { line: 0 }),
        kind: 'parse_error',
        intent: 'read',
      },
      {
        run: () => fs.readText(p, { maxBytes: MAX_READ_BYTES + 1 }),
        kind: 'file_too_large',
        intent: 'read',
      },
      {
        run: () => fs.edit(p, 'absent', 'new'),
        kind: 'text_not_found',
        intent: 'edit',
      },
      {
        run: () => fs.edit(p, 'one', 'new', { expectedHash: 'sha256:stale' }),
        kind: 'hash_mismatch',
        intent: 'edit',
      },
      {
        run: () => fs.edit(p, 'one', 'new', { expectedHash: 'sha256:whole' }),
        kind: 'ambiguous_text_match',
        intent: 'edit',
      },
      {
        run: () =>
          fs.writeTextAtomic(p, 'new', {
            mode: 'create',
            encoding: 'utf-16le',
          }),
        kind: 'parse_error',
        intent: 'write',
      },
    ];
    for (const entry of cases) {
      emit.mockClear();
      await expect(entry.run()).rejects.toMatchObject({ kind: entry.kind });
      const failures = emit.mock.calls
        .map(([event]) => event)
        .filter((event) => event.type === 'fs.denied');
      expect(failures).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({
            errorKind: entry.kind,
            intent: entry.intent,
            pathHash: createHash('sha256').update(p).digest('hex').slice(0, 16),
          }),
        }),
      ]);
    }
  });

  // 【補足】editAtomic は内部で「読む → 書く」の 2 操作になる。書き込み側がリモートで
  // hash_mismatch（他者が先に変更した）になったとき、fs.denied は 1 回だけで、その pathHash が
  // 先行する読み込みの fs.access と同じであることを確認する（入れ子の操作で二重監査しないこと）。
  it('audits a nested edit failure once using the same path as its read', async () => {
    const fs = setup();
    const p = await fs.resolve('a', 'write');
    request.mockResolvedValueOnce({
      content: 'one',
      sizeBytes: 3,
      hash: 'sha256:whole',
    });
    request.mockRejectedValueOnce(
      new SshWorkspaceError('hash_mismatch', 'changed'),
    );
    await expect(
      fs.editAtomic(p, 'one', 'new', { expectedHash: 'sha256:whole' }),
    ).rejects.toMatchObject({
      kind: 'hash_mismatch',
    });
    const events = emit.mock.calls.map(([event]) => event);
    const failures = events.filter((event) => event.type === 'fs.denied');
    expect(failures).toHaveLength(1);
    expect(failures[0].data).toMatchObject({
      pathHash: events.find((event) => event.type === 'fs.access').data
        .pathHash,
    });
  });

  // 【補足】バイト範囲読み込み（readBytesWindow）は、部分データに全体のハッシュを付けると
  // 誤解を招くので hash を返さないことを確認する（toEqual で余分なキーが無いことまで検証）。
  // また readBytes（全体読み込み）は全体が揃わない（truncated）場合 file_too_large になる。
  it('returns byte window metadata without a misleading full-file hash', async () => {
    const fs = setup();
    const p = await fs.resolve('a', 'read');
    request.mockResolvedValue({
      data: Buffer.from('bc').toString('base64'),
      sizeBytes: 4,
      hash: 'sha256:whole',
    });
    expect(await fs.readBytesWindow(p, { offset: 1, maxBytes: 2 })).toEqual({
      buffer: Buffer.from('bc'),
      sizeBytes: 4,
      returnedBytes: 2,
      offset: 1,
      truncated: true,
    });
    await expect(fs.readBytes(p)).rejects.toMatchObject({
      kind: 'file_too_large',
    });
  });

  // 【補足】editAtomic は、読んだ時点のハッシュを expectedHash として付けた条件付き書き込みを
  // 送る（楽観的ロック: 途中で他者が変更していればリモートが拒否する）。置換文字列 '$&' は
  // String.prototype.replace では「一致部分」を表す特殊パターンだが、ここでは文字どおり '$&' として
  // 書き込まれることを検証する。後半は、読んだハッシュが期待値と違えば書き込み要求を送らずに
  // hash_mismatch になること（request が 3 回目以降呼ばれない）の確認。
  it('sends conditional edits with the read hash and preserves replacement literals', async () => {
    const fs = setup();
    const p = await fs.resolve('a', 'edit');
    request.mockResolvedValueOnce({
      content: 'hello\n',
      sizeBytes: 6,
      hash: 'sha256:before',
    });
    request.mockResolvedValueOnce({
      created: false,
      sizeBytes: 3,
      hash: 'sha256:after',
    });
    await fs.editAtomic(p, 'hello', '$&', { expectedHash: 'sha256:before' });
    expect(request).toHaveBeenLastCalledWith(
      'write',
      {
        path: '/srv/project/a',
        content: '$&\n',
        mode: 'replace',
        expectedHash: 'sha256:before',
      },
      expect.any(AbortSignal),
    );
    request.mockResolvedValueOnce({
      content: 'changed',
      sizeBytes: 7,
      hash: 'sha256:new',
    });
    await expect(
      fs.editAtomic(p, 'changed', 'bad', { expectedHash: 'sha256:old' }),
    ).rejects.toMatchObject({ kind: 'hash_mismatch' });
    expect(request).toHaveBeenCalledTimes(3);
  });

  // 【補足】リモートからの拒否（symlink_escape → 400）や接続断（ssh_failed → io_error 503）は、
  // リトライもローカルへのフォールバックもせずにそのまま呼び出し元へ伝えることを確認する。
  // ローカルにフォールバックすると、リモートとは別のファイルを読んでしまうため。
  it('propagates remote denial and connection failures without retry or local fallback', async () => {
    const fs = setup();
    const p = await fs.resolve('a', 'read');
    request.mockRejectedValueOnce(
      new SshWorkspaceError('symlink_escape', 'Outside target'),
    );
    await expect(fs.readText(p)).rejects.toMatchObject({
      kind: 'symlink_escape',
      status: 400,
    });
    request.mockRejectedValueOnce(
      new SshWorkspaceError('ssh_failed', 'Connection lost'),
    );
    await expect(fs.readText(p)).rejects.toMatchObject({
      kind: 'io_error',
      status: 503,
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'fs.denied' }),
    );
  });

  // 【補足】既存ファイルが BOM 付き・CRLF の場合、メタ情報を指定せずに書き込んでも、元の BOM と
  // 改行コードを保って書き戻すことを、replace（条件付き）と overwrite の両モードで検証する。
  // 読み込み時は BOM を外して返すので、それを編集して書くと BOM が消える、という事故を防ぐため。
  it.each(['replace', 'overwrite'] as const)(
    'preserves existing BOM and CRLF on %s writes without metadata',
    async (mode) => {
      const fs = setup();
      const p = await fs.resolve('a', 'write');
      request.mockImplementation(async (operation, params) =>
        operation === 'read'
          ? {
              content: '\ufeffbefore\r\n',
              sizeBytes: 11,
              hash: 'sha256:before',
            }
          : {
              created: false,
              sizeBytes: Buffer.byteLength(params.content),
              hash: 'sha256:after',
            },
      );
      const read = await fs.readText(p);
      expect(read.content).toBe('before\r\n');
      const content = read.content.replace('before\r\n', 'after\n');
      const written =
        mode === 'replace'
          ? await fs.writeTextAtomic(p, content, {
              mode,
              expectedHash: 'sha256:before',
            })
          : await fs.writeTextOverwrite(p, content);
      expect(request).toHaveBeenLastCalledWith(
        'write',
        expect.objectContaining({ content: '\ufeffafter\r\n', mode }),
        expect.any(AbortSignal),
      );
      expect(written.meta).toMatchObject({ bom: true, lineEnding: 'crlf' });
    },
  );

  // 【補足】bom: false / lineEnding: 'lf' を明示した場合はそれが優先され、内容中の BOM と CRLF が
  // 取り除かれて書き込まれることを確認する。明示指定があるので既存ファイルの読み込みは不要
  // （request は書き込みの 1 回だけ）。
  it('honors explicit text metadata overrides', async () => {
    const fs = setup();
    const p = await fs.resolve('a', 'write');
    request.mockResolvedValue({
      created: false,
      sizeBytes: 6,
      hash: 'sha256:after',
    });
    const written = await fs.writeTextAtomic(p, '\ufeffafter\r\n', {
      mode: 'replace',
      expectedHash: 'sha256:before',
      bom: false,
      lineEnding: 'lf',
    });
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenLastCalledWith(
      'write',
      expect.objectContaining({ content: 'after\n' }),
      expect.any(AbortSignal),
    );
    expect(written.meta).toMatchObject({ bom: false, lineEnding: 'lf' });
  });

  // 【補足】writeTextOverwrite は書き込み前にメタ情報（BOM/改行）を知るため既存ファイルを読む。
  // ファイルが無い（path_not_found）なら新規作成として進めてよいが、接続断などで読めなかった場合は
  // 既存の書式を壊しうるので書き込まずに io_error で失敗することを検証する。
  it('creates through overwrite when absent, but does not write after an SSH metadata-read failure', async () => {
    const fs = setup();
    const p = await fs.resolve('new', 'write');
    request.mockRejectedValueOnce(
      new SshWorkspaceError('path_not_found', 'Missing file'),
    );
    request.mockResolvedValueOnce({
      created: true,
      sizeBytes: 3,
      hash: 'sha256:new',
    });
    expect((await fs.writeTextOverwrite(p, 'new')).created).toBe(true);
    request.mockRejectedValueOnce(
      new SshWorkspaceError('ssh_failed', 'Connection lost'),
    );
    await expect(fs.writeTextOverwrite(p, 'changed')).rejects.toMatchObject({
      kind: 'io_error',
    });
    expect(request).toHaveBeenCalledTimes(3);
  });
  // 【補足】未信頼ワークスペースでも読み取り系（read/list/glob/stat）はすべて許可され、実際に
  // リモートへ要求が飛ぶ一方、書き込みは untrusted_workspace で拒否され（request は読み取り 4 回のみ）、
  // fs.denied が記録されることを確認する。
  it('permits all read intents while preserving the write trust gate', async () => {
    const fs = setup(false);
    for (const intent of ['read', 'list', 'glob', 'stat'] as const) {
      expect(await fs.resolve('a', intent)).toBe(
        path.join('/local/anchor', 'a'),
      );
    }
    const p = await fs.resolve('a', 'read');
    request.mockResolvedValueOnce({
      content: 'text',
      sizeBytes: 4,
      hash: 'sha256:read',
    });
    expect((await fs.readText(p)).content).toBe('text');
    request.mockResolvedValueOnce({ kind: 'file', sizeBytes: 4 });
    expect(await fs.stat(p)).toMatchObject({ kind: 'file' });
    request.mockResolvedValueOnce([]);
    expect(await fs.list(p)).toEqual([]);
    request.mockResolvedValueOnce({ paths: [] });
    expect(await fs.glob('*')).toEqual([]);
    await expect(
      fs.writeTextAtomic(p, 'bad', { mode: 'create' }),
    ).rejects.toMatchObject({ kind: 'untrusted_workspace' });
    expect(request).toHaveBeenCalledTimes(4);
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'fs.denied',
        data: expect.objectContaining({ errorKind: 'untrusted_workspace' }),
      }),
    );
  });

  // 【補足】リモートが返す「決定的な（再試行しても結果が変わらない）」エラーコードを HTTP ステータスへ
  // 対応付ける表。422 = 処理できない内容、400 = 不正な要求、413 = 大きすぎる。
  it.each([
    ['unsupported_encoding', 422],
    ['not_file', 422],
    ['not_directory', 422],
    ['unsupported_pattern', 400],
    ['invalid_argument', 400],
    ['too_large', 413],
  ] as const)(
    'maps deterministic remote failure %s to %s',
    async (code, status) => {
      const fs = setup();
      const p = await fs.resolve('a', 'read');
      request.mockRejectedValueOnce(new SshWorkspaceError(code, code));
      await expect(fs.stat(p)).rejects.toMatchObject({ status });
    },
  );

  // 【補足】'one\n' は 1 行として数える（末尾の改行の後ろに空の 2 行目があるとはみなさない）。
  // 数えてしまうと limit: 1 で hasMore: true と誤報告し、クライアントが無駄に続きを要求する。
  it('does not count a trailing newline as another readable line', async () => {
    const fs = setup();
    const p = await fs.resolve('a', 'read');
    request.mockResolvedValue({
      content: 'one\n',
      sizeBytes: 4,
      hash: 'sha256:read',
    });
    expect(await fs.readText(p, { limit: 1 })).toMatchObject({
      meta: { originalLineCount: 1, hasMore: false },
    });
    expect((await fs.readText(p)).content).toBe('one\n');
  });

  // 【補足】edit（ハッシュ指定なし）は最初の一致だけを置換する（'one one' → 'two one'）。一方
  // editAtomic は置換対象が一意でなければ ambiguous_text_match で拒否する。どちらも書き込みには
  // 読んだ時点のハッシュを expectedHash として付け、読み書きの間の変更を検出する。
  it('uses first-match semantics for a hashless edit while atomic edits require uniqueness', async () => {
    const fs = setup();
    const p = await fs.resolve('a', 'edit');
    request
      .mockResolvedValueOnce({
        content: 'one one',
        sizeBytes: 7,
        hash: 'sha256:read',
      })
      .mockResolvedValueOnce({
        created: false,
        sizeBytes: 7,
        hash: 'sha256:write',
      });
    await fs.edit(p, 'one', 'two');
    expect(request).toHaveBeenLastCalledWith(
      'write',
      expect.objectContaining({
        content: 'two one',
        expectedHash: 'sha256:read',
      }),
      expect.any(AbortSignal),
    );
    request.mockResolvedValueOnce({
      content: 'one one',
      sizeBytes: 7,
      hash: 'sha256:read',
    });
    await expect(
      fs.editAtomic(p, 'one', 'two', { expectedHash: 'sha256:read' }),
    ).rejects.toMatchObject({ kind: 'ambiguous_text_match' });
    expect(request).toHaveBeenCalledTimes(3);
  });

  // 【補足】16 MiB を超えるバイナリ書き込みは、base64 変換（メモリを約 1.33 倍消費）や SSH 送信の
  // 前に file_too_large（413）で拒否することを確認する。
  it('rejects oversized uploads before encoding or contacting SSH', async () => {
    const fs = setup();
    const p = await fs.resolve('a', 'write');
    await expect(
      fs.writeBytesAtomic(p, Buffer.alloc(16 * 1024 * 1024 + 1)),
    ).rejects.toMatchObject({ status: 413, kind: 'file_too_large' });
    expect(request).not.toHaveBeenCalled();
  });

  // 【補足】リモートの glob が「結果が不完全（truncated）」と返した場合、件数が maxResults 未満でも
  // その truncated フラグを保持して返すことを確認する（件数だけで完全性を判断させないため）。
  // リモートパスはローカル表現に変換されて返る。
  it('preserves remote glob incompleteness below the requested result cap', async () => {
    request.mockResolvedValueOnce({
      paths: ['/srv/project/visible.txt'],
      truncated: true,
    });
    const matches = await setup().glob('*.txt', { maxResults: 10 });
    expect([...matches]).toEqual([path.join('/local/anchor', 'visible.txt')]);
    expect(matches).toHaveProperty('truncated', true);
  });

  // 【補足】SSH 通信中にランタイムの世代が閉じられた（ワークスペースの切り替え・削除など）場合、
  // 返ってきた結果は古いものとして破棄し例外にすることを確認する。クライアントの後始末（dispose）は
  // その場合でも 1 回行われる。
  it('rejects a result if its runtime generation closes while SSH is active', async () => {
    let open = true;
    const fs = setup(true, () => {
      if (!open) throw new Error('closed');
    });
    const p = await fs.resolve('a', 'read');
    request.mockImplementationOnce(async () => {
      open = false;
      return { content: 'stale', sizeBytes: 5, hash: 'sha256:stale' };
    });
    await expect(fs.readText(p)).rejects.toThrow('closed');
    expect(dispose).toHaveBeenCalledOnce();
  });
});
