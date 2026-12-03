/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: serve/workspace-recovery-worker.ts（マネージドエージェントサーバー（Java）が起動する
// 「リカバリーバンドル」作成（capture）・検証（verify）用の子プロセス本体）の単体テスト。
// 本物の Java 親プロセスの代わりに、fixture() が作る RPC モック（RecoveryRpc）が親の応答を模倣する。
// 主な検証観点:
// - capture → verify の往復、ページング再開時に同じマニフェストを生成する冪等性（idempotency）
// - 移行（migration）時の QWEN_HOME 環境チェック
// - 作業中・リトライ時に元ワークスペースやファイル履歴が変化した場合に source_drift で失敗し `invalidate` を通知すること
// - サポート外のエントリ（絶対/壊れたシンボリックリンク、ハードリンク等）の拒否
// - 標準入出力 RPC（createRecoveryRpc）の応答 ID 対応付け
// どのテストでも、異常時は親へ `finish`（成功確定）を送らないこと、権限側の書き込み（transaction / resource）を
// 行わないことを繰り返し確認している。
import {
  cp,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  recoveryDigest,
  recoveryJson,
  type RecoveryRpc,
} from './workspace-recovery-bundle.js';
import {
  createRecoveryRpc,
  runRecoveryWorker,
} from './workspace-recovery-worker.js';
import type { RecoverySessionSource } from './workspace-recovery-session.js';

// 【補足】各テストで作った一時ディレクトリ。afterEach で vi.stubEnv による環境変数の差し替えを戻し、ディレクトリを削除する。
const temporary: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of temporary.splice(0))
    await rm(root, { recursive: true, force: true });
});

// 【補足】テスト環境一式を作る。構成:
// 1. 一時ディレクトリ配下に source（元ワークスペース。'file' を 1 つ含む）、bundle（出力先）、history（ファイル履歴）を作る。
//    bundle/workspace には source をあらかじめコピーしておく（本番では親（Java）側がコピーする想定）。
//    tmpdir を realpath するのは、macOS の /var → /private/var のようなシンボリックリンクで
//    パス比較が食い違わないようにするため。
// 2. 35 件のセッション（rows）を作る。workspaceId と状態（READY / ARCHIVED）を交互に変え、
//    1 ページ 32 件のページングが 2 ページ以上になるようにしている。
// 3. context（親から返す操作情報）と、親を模倣する rpc を作る。rpc は呼ばれたメソッド名を calls に記録し、
//    sessions / assetPage はキーより後を 32 件ずつ返す。asset は同じキーで異なるメタデータが来たら
//    asset_conflict（再実行時に以前の記録と食い違わないことの検査）。想定外のメソッドは例外にする。
// 4. interrupt() を呼ぶと、次の sessionComplete が 1 回だけ injected_io_failure で失敗する（中断の再現）。
async function fixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'w1b-worker-'));
  temporary.push(root);
  const sourceRoot = join(root, 'source');
  const bundleRoot = join(root, 'bundle');
  const fileHistoryRoot = join(root, 'history');
  await mkdir(sourceRoot);
  await mkdir(bundleRoot);
  await mkdir(fileHistoryRoot);
  await writeFile(join(sourceRoot, 'file'), 'preserved');
  await cp(sourceRoot, join(bundleRoot, 'workspace'), { recursive: true });
  const rows = Array.from({ length: 35 }, (_, ordinal) => {
    const sessionId = `session-${String(ordinal).padStart(3, '0')}`;
    const source: RecoverySessionSource = {
      sessionId,
      binding: {
        tenantId: 'tenant',
        workspaceId: `workspace-${ordinal % 2}`,
        workspaceGeneration: '1',
        storageId: 'storage',
        cwdRelative: '.',
        contextConfigRef: 'config',
        contextRevision: '1',
      },
      configRef: 'config',
      policyRef: 'policy',
      approvalMode: 'default',
      publicSession: {
        version: 1,
        status: ordinal % 2 ? 'ARCHIVED' : 'READY',
        lastSequence: 0,
        harnessBootId: null,
        harnessEventEpoch: 0,
        harnessLastEventId: 0,
        deletedAt: null,
      },
      creation: {
        actorIdHex: '01',
        idempotencyKey: sessionId,
        requestDigest: recoveryDigest(sessionId),
        turnId: null,
        createdAt: 1,
      },
      head: null,
      retirement: null,
    };
    const sourceJson = JSON.stringify(source);
    return {
      sessionId,
      source,
      sourceJson,
      sourceDigest: recoveryDigest(sourceJson),
    };
  });
  const context = {
    protocol: 'workspace-recovery/1',
    mode: 'capture',
    request: {
      operationId: '00000000-0000-4000-8000-000000000001',
      tenantId: 'tenant',
      storageId: 'storage',
      sourceRoot,
      bundleRoot,
      fileHistoryRoot,
      fenceOperationId: '00000000-0000-4000-8000-000000000002',
      mountRevision: 2,
    },
    registration: {
      tenantId: 'tenant',
      storageId: 'storage',
      mountRevision: 2,
    },
    sourceDigest: recoveryDigest(
      rows.map((row) => `${row.sourceJson}\n`).join(''),
    ),
    sessionCount: rows.length,
    capture: null as null | { operationId: string; manifestDigest: string },
  };
  const assets = new Map<string, unknown>();
  const calls: string[] = [];
  let failComplete = false;
  const rpc: RecoveryRpc = async (method, value) => {
    calls.push(method);
    const params = value as Record<string, unknown>;
    if (method === 'context') return context;
    if (method === 'sessions') {
      const pending = rows.filter(
        (row) => row.sessionId > String(params['afterSessionId'] ?? ''),
      );
      return {
        sessions: pending.slice(0, 32),
        nextSessionId: pending.length > 32 ? pending[31].sessionId : null,
      };
    }
    if (method === 'nextRef') return null;
    if (method === 'sessionComplete') {
      if (failComplete) {
        failComplete = false;
        throw new Error('injected_io_failure');
      }
      return { complete: true };
    }
    if (method === 'asset') {
      const key = String(params['key']);
      if (
        assets.has(key) &&
        recoveryJson(assets.get(key)) !== recoveryJson(params['metadata'])
      )
        throw new Error('asset_conflict');
      assets.set(key, params['metadata']);
      return params['metadata'];
    }
    if (method === 'assetLookup')
      return assets.get(String(params['key'])) ?? null;
    if (method === 'assetPage') {
      const pending = [...assets]
        .sort(([a], [b]) => a.localeCompare(b))
        .filter(([key]) => key > String(params['afterKey'] ?? ''));
      return {
        assets: pending
          .slice(0, 32)
          .map(([key, metadata]) => ({ key, metadata })),
        nextKey: pending.length > 32 ? pending[31][0] : null,
      };
    }
    if (method === 'finish')
      return {
        ...params,
        result: {
          ...(params['result'] as object),
          authorityCompatible: context.mode === 'capture',
          activation: false,
        },
      };
    throw new Error(`Unexpected authority mutation/read ${method}`);
  };
  return {
    context,
    rpc,
    calls,
    root,
    assets,
    rows,
    interrupt: () => {
      failComplete = true;
    },
  };
}

describe('workspace recovery private worker', () => {
  // 【補足】削除済み（DELETED）で head が回収済み、retiredHead（退役時のジャーナル先頭情報）だけが残る
  // 「墓標（tombstone）」セッションを capture し、sessions.ndjson に retiredHead がそのまま保存されることを確認する。
  // その後 mode を verify に切り替え、元ワークスペースを削除してもバンドルだけで内容検証（contentVerified）に成功すること、
  // 権限側の書き込み（transaction / resource）を一切呼ばないこと、入力オブジェクトを書き換えないことを確認する。
  it('captures and verifies a collected tombstone while preserving its retired authority', async () => {
    const f = await fixture();
    const original = f.rows[0].source;
    const retiredHead = {
      tenantId: original.binding.tenantId,
      workspaceId: 'private-key',
      sessionId: original.sessionId,
      state: 'DELETED',
      writerId: null,
      writerGeneration: 9,
      writerLeaseUntil: null,
      journalRevision: 7,
      committedSequence: 12,
      lastCommitDigest: 'a'.repeat(64),
      activationEpoch: 4,
      latestCheckpointResourceId: null,
      compactedThroughRevision: 7,
      recoveryStatus: 'READY',
      recoveryDetailCode: null,
    };
    const source: RecoverySessionSource = {
      ...original,
      head: null,
      retiredHead,
      publicSession: {
        ...original.publicSession,
        status: 'DELETED',
        deletedAt: 1,
      },
      retirement: {
        tenantId: original.binding.tenantId,
        sessionId: original.sessionId,
        operationId: 'delete',
        generation: 1,
        retiredAt: 2,
        recoveryProtected: false,
      },
    };
    const sourceJson = JSON.stringify(source);
    Object.assign(f.rows[0], {
      source,
      sourceJson,
      sourceDigest: recoveryDigest(sourceJson),
    });
    f.context.sourceDigest = recoveryDigest(
      f.rows.map((row) => `${row.sourceJson}\n`).join(''),
    );
    const captured = (await runRecoveryWorker(f.rpc)) as {
      manifestDigest: string;
    };
    const lines = await readFile(
      join(f.context.request.bundleRoot, '.w1-recovery/sessions.ndjson'),
      'utf8',
    );
    const saved = JSON.parse(lines.split('\n')[0]) as RecoverySessionSource;
    expect(saved.retiredHead).toEqual(retiredHead);
    expect(saved.head).toBeNull();
    f.context.capture = {
      operationId: f.context.request.operationId,
      manifestDigest: captured.manifestDigest,
    };
    f.context.request.operationId = '00000000-0000-4000-8000-000000000003';
    f.context.mode = 'verify';
    await rm(f.context.request.sourceRoot, { recursive: true });
    const verified = (await runRecoveryWorker(f.rpc)) as {
      result: Record<string, unknown>;
    };
    expect(verified.result).toMatchObject({
      contentVerified: true,
      activation: false,
    });
    expect(f.calls).not.toContain('transaction');
    expect(f.calls).not.toContain('resource');
    expect(source.retiredHead).toEqual(retiredHead);
    expect(source.publicSession.status).toBe('DELETED');
  });

  // 【補足】移行（migration）時の環境チェックを通過するケース。QWEN_HOME が正規形・末尾スラッシュ付き・
  // スラッシュ重複でも、正規化後に fileHistoryRoot と一致すれば受け入れること。
  // context は verify モードかつ capture: null なので、チェック通過後に capture_not_sealed で止まる
  // ＝「環境チェックの先まで進んだ」ことを、このエラーで確認している。
  it.each(['canonical', 'trailing-slash', 'doubled-slash'])(
    'accepts %s QWEN_HOME at the migration environment gate',
    async (kind) => {
      const f = await fixture();
      const home = join(f.root, 'home');
      const history = join(home, 'file-history');
      await mkdir(history, { recursive: true });
      for (const path of [
        'workspace',
        'file-history',
        'authority/objects',
        '.w1-recovery',
      ])
        await mkdir(join(f.context.request.bundleRoot, path), {
          recursive: true,
        });
      vi.stubEnv(
        'QWEN_HOME',
        kind === 'trailing-slash'
          ? `${home}/`
          : kind === 'doubled-slash'
            ? `${home.replace('/home', '//home')}//`
            : home,
      );
      const rpc: RecoveryRpc = async (method, params) =>
        method === 'context'
          ? {
              ...f.context,
              mode: 'verify',
              request: { ...f.context.request, fileHistoryRoot: history },
              migration: {
                targetRoot: join(f.root, 'target'),
                targetMarker: {
                  digest: recoveryDigest('marker'),
                  byteLength: 6,
                },
              },
            }
          : f.rpc(method, params);
      await expect(runRecoveryWorker(rpc)).rejects.toThrow(
        'capture_not_sealed',
      );
      expect(f.calls).not.toContain('finish');
    },
  );

  // 【補足】移行時の環境チェックで拒否されるケース: QWEN_HOME 未設定、相対パス、シンボリックリンク経由、
  // 履歴ディレクトリが QWEN_HOME/file-history と別の場所、末尾が `/.`、`child/..` を含むパス。
  // いずれも migration_history_environment_mismatch で、finish まで進まないこと。
  // 【補足】移行先の実パスと履歴の位置がずれたまま移行すると、ファイル履歴が別の場所に書かれてしまうため厳格に検査する。
  it.each([
    'unset',
    'relative',
    'symlink',
    'different-history',
    'dot',
    'parent',
  ])(
    'refuses the migration before completion with %s QWEN_HOME',
    async (kind) => {
      const f = await fixture();
      const home = join(f.root, 'home');
      const history = join(home, 'file-history');
      await mkdir(history, { recursive: true });
      await mkdir(join(home, 'child'));
      if (kind === 'symlink') await symlink(home, join(f.root, 'alias'));
      vi.stubEnv(
        'QWEN_HOME',
        kind === 'unset'
          ? undefined
          : kind === 'relative'
            ? '.'
            : kind === 'symlink'
              ? join(f.root, 'alias')
              : kind === 'dot'
                ? `${home}/.`
                : kind === 'parent'
                  ? `${home}/child/..`
                  : home,
      );
      const rpc: RecoveryRpc = async (method, params) =>
        method === 'context'
          ? {
              ...f.context,
              request: {
                ...f.context.request,
                fileHistoryRoot:
                  kind === 'different-history'
                    ? f.context.request.fileHistoryRoot
                    : history,
              },
              migration: {
                targetRoot: join(f.root, 'target'),
                targetMarker: {
                  digest: recoveryDigest('marker'),
                  byteLength: 6,
                },
              },
            }
          : f.rpc(method, params);
      await expect(runRecoveryWorker(rpc)).rejects.toThrow(
        'migration_history_environment_mismatch',
      );
      expect(f.calls).not.toContain('finish');
    },
  );

  // 【補足】元ワークスペースにサポート外のエントリ（絶対パスを指すシンボリックリンク、リンク先が無いリンク、
  // ファイルの子を指すリンク、ハードリンク）がある場合、unsupported_source_entry で失敗し、
  // 親へ `invalidate` をちょうど 1 回、同じコードで通知すること。エラーには entryPath と reason が付く。
  // 名前に改行を含めているのは、パスがそのまま（エスケープ等で壊れず）報告されることの確認。
  // ハードリンクは 2 つの名前のどちらが先に検出されるか不定なので、正規表現でどちらも許容している。
  it.each(['absolute', 'dangling', 'not-directory', 'hardlink'])(
    'invalidates a fresh unsupported %s entry with its own code and private path',
    async (kind) => {
      const f = await fixture();
      const source = f.context.request.sourceRoot;
      const name = 'unsupported\nentry';
      if (kind === 'hardlink')
        await link(join(source, 'file'), join(source, name));
      else
        await symlink(
          kind === 'absolute'
            ? join(source, 'file')
            : kind === 'not-directory'
              ? 'file/child'
              : 'absent',
          join(source, name),
        );
      let invalidatedCode: unknown;
      const rpc: RecoveryRpc = async (method, params) => {
        if (method === 'invalidate') {
          f.calls.push(method);
          invalidatedCode = (params as { code: unknown }).code;
          return { state: 'INVALIDATED' };
        }
        return f.rpc(method, params);
      };
      await expect(runRecoveryWorker(rpc)).rejects.toMatchObject({
        message: 'unsupported_source_entry',
        entryPath:
          kind === 'hardlink'
            ? expect.stringMatching(/^source\/(file|unsupported\nentry)$/)
            : `source/${name}`,
        reason:
          kind === 'hardlink' ? 'unsupported_file_type' : 'unsupported_symlink',
      });
      expect(invalidatedCode).toBe('unsupported_source_entry');
      expect(f.calls.filter((method) => method === 'invalidate')).toHaveLength(
        1,
      );
      expect(f.calls).not.toContain('finish');
    },
  );

  // 【補足】capture の同じパス内で、あるエントリの asset 記録（親への commit）直後に元のファイル/ディレクトリを
  // 削除すると、後続の再確認（【推測】capture 終盤の recheck）で source_drift として検出され、invalidate されること。
  it.each(['file', 'nested'])(
    'invalidates original %s removed after its entry commit in the same capture pass',
    async (name) => {
      const f = await fixture();
      if (name === 'nested') {
        const original = join(f.context.request.sourceRoot, name);
        await mkdir(original);
        await writeFile(join(original, 'child'), 'retained');
        await cp(
          original,
          join(f.context.request.bundleRoot, 'workspace', name),
          {
            recursive: true,
          },
        );
      }
      const rpc: RecoveryRpc = async (method, params) => {
        if (method === 'invalidate') {
          f.calls.push(method);
          return { state: 'INVALIDATED' };
        }
        const result = await f.rpc(method, params);
        if (
          method === 'asset' &&
          (params as { metadata: { path?: string } }).metadata.path ===
            `workspace/${name}`
        )
          await rm(join(f.context.request.sourceRoot, name), {
            recursive: true,
          });
        return result;
      };
      await expect(runRecoveryWorker(rpc)).rejects.toThrow('source_drift');
      expect(f.calls).toContain('invalidate');
      expect(f.calls).not.toContain('finish');
    },
  );

  // 【補足】中断→再試行のシナリオ。boundary（中断する境界）× mutation（再試行前の変更）の全組み合わせを検証する。
  // - boundary='entry': 'workspace/file' の asset 記録直後に injected_io_failure を投げて中断。
  // - boundary='session': fixture の interrupt() で最初の sessionComplete を失敗させて中断。
  // 再試行前に元を変更（内容変更、削除、コピー側も削除、ルートごと削除、ルートをシンボリックリンク/ファイルに置換、
  // 新たなハードリンク追加）すると、2 回目の実行は前回記録との食い違いを source_drift として検出し invalidate すること。
  // flatMap で [boundary, mutation] の組を生成し、it.each に渡している。
  it.each(
    ['entry', 'session'].flatMap((boundary) =>
      [
        'changed',
        'missing',
        'missing-both',
        'missing-root',
        'root-alias',
        'root-file',
        'hardlink',
      ].map((mutation) => [boundary, mutation]),
    ),
  )(
    'invalidates a source on retry after an interrupted %s commit (%s)',
    async (boundary, mutation) => {
      const f = await fixture();
      let interrupted = false;
      if (boundary === 'session') f.interrupt();
      const rpc: RecoveryRpc = async (method, params) => {
        if (method === 'invalidate') {
          f.calls.push(method);
          return { state: 'INVALIDATED' };
        }
        const result = await f.rpc(method, params);
        if (boundary === 'entry' && method === 'asset' && !interrupted) {
          const metadata = (params as { metadata: { path?: string } }).metadata;
          if (metadata.path === 'workspace/file') {
            interrupted = true;
            throw new Error('injected_io_failure');
          }
        }
        return result;
      };
      await expect(runRecoveryWorker(rpc)).rejects.toThrow(
        'injected_io_failure',
      );
      const original = join(f.context.request.sourceRoot, 'file');
      if (mutation === 'changed') await writeFile(original, 'changed');
      else if (mutation === 'missing-root')
        await rm(f.context.request.sourceRoot, { recursive: true });
      else if (mutation.startsWith('root-')) {
        const retained = join(f.root, 'retained-source');
        await rename(f.context.request.sourceRoot, retained);
        if (mutation === 'root-alias')
          await symlink(retained, f.context.request.sourceRoot);
        else await writeFile(f.context.request.sourceRoot, 'replacement');
      } else if (mutation.startsWith('missing')) {
        await rm(original);
        if (mutation === 'missing-both')
          await rm(join(f.context.request.bundleRoot, 'workspace/file'));
      } else await link(original, join(f.root, 'other-link'));
      await expect(runRecoveryWorker(rpc)).rejects.toThrow('source_drift');
      expect(f.calls).toContain('invalidate');
      expect(f.calls).not.toContain('finish');
    },
  );

  // 【補足】ファイル履歴のルート（親ディレクトリ）が、あるセッションの sessionComplete 後に差し替えられた
  // （リネームしてファイルで置換）場合、同じパス内でも検出されること。最初（session-000）と最後（session-034）の
  // どちらのタイミングで差し替えても、後続の再確認で source_drift → invalidate になる。
  it.each(['session-000', 'session-034'])(
    'invalidates a history parent replaced after %s completes in the same pass',
    async (sessionId) => {
      const f = await fixture();
      const original = join(f.context.request.fileHistoryRoot, 'session-000');
      await mkdir(original);
      await writeFile(join(original, 'preimage'), 'retained');
      await mkdir(join(f.context.request.bundleRoot, 'file-history'));
      await cp(
        original,
        join(f.context.request.bundleRoot, 'file-history/session-000'),
        { recursive: true },
      );
      const rpc: RecoveryRpc = async (method, params) => {
        if (method === 'invalidate') {
          f.calls.push(method);
          return { state: 'INVALIDATED' };
        }
        const result = await f.rpc(method, params);
        if (
          method === 'sessionComplete' &&
          (params as { sessionId: string }).sessionId === sessionId
        ) {
          await rename(
            f.context.request.fileHistoryRoot,
            join(f.root, 'retained-history'),
          );
          await writeFile(f.context.request.fileHistoryRoot, 'replacement');
        }
        return result;
      };
      await expect(runRecoveryWorker(rpc)).rejects.toThrow('source_drift');
      expect(f.calls).toContain('invalidate');
      expect(f.calls).not.toContain('finish');
    },
  );

  // 【補足】上の中断→再試行テストのファイル履歴版。'file-history/session-000/preimage' の記録直後
  // またはセッション完了時に中断し、再試行前に履歴を削除・履歴ルートをシンボリックリンク/ファイルに置換すると、
  // 2 回目の実行で source_drift として検出されること。
  it.each(
    ['entry', 'session'].flatMap((boundary) =>
      ['missing', 'parent-alias', 'parent-file'].map((mutation) => [
        boundary,
        mutation,
      ]),
    ),
  )(
    'invalidates a changed history root on retry after an interrupted %s commit (%s)',
    async (boundary, mutation) => {
      const f = await fixture();
      const source = join(f.context.request.fileHistoryRoot, 'session-000');
      await mkdir(source);
      await writeFile(join(source, 'preimage'), 'retained');
      await mkdir(join(f.context.request.bundleRoot, 'file-history'));
      await cp(
        source,
        join(f.context.request.bundleRoot, 'file-history/session-000'),
        {
          recursive: true,
        },
      );
      let interrupted = false;
      if (boundary === 'session') f.interrupt();
      const rpc: RecoveryRpc = async (method, params) => {
        if (method === 'invalidate') {
          f.calls.push(method);
          return { state: 'INVALIDATED' };
        }
        const result = await f.rpc(method, params);
        if (boundary === 'entry' && method === 'asset' && !interrupted) {
          const metadata = (params as { metadata: { path?: string } }).metadata;
          if (metadata.path === 'file-history/session-000/preimage') {
            interrupted = true;
            throw new Error('injected_io_failure');
          }
        }
        return result;
      };
      await expect(runRecoveryWorker(rpc)).rejects.toThrow(
        'injected_io_failure',
      );
      if (mutation === 'missing') await rm(source, { recursive: true });
      else {
        const retained = join(f.root, 'retained-history');
        await rename(f.context.request.fileHistoryRoot, retained);
        if (mutation === 'parent-alias')
          await symlink(retained, f.context.request.fileHistoryRoot);
        else await writeFile(f.context.request.fileHistoryRoot, 'replacement');
      }
      await expect(runRecoveryWorker(rpc)).rejects.toThrow('source_drift');
      expect(f.calls).toContain('invalidate');
      expect(f.calls).not.toContain('finish');
    },
  );

  // 【補足】最初の棚卸し（compareTree でのツリー比較）の後、最初の sessionComplete のタイミングで元ファイルの内容を
  // 書き換えると、capture 終盤の再確認で source_drift → invalidate になること（作業中の変更の検出）。
  it('invalidates a file source changed after its initial inventory', async () => {
    const f = await fixture();
    let changed = false;
    const rpc: RecoveryRpc = async (method, params) => {
      if (method === 'sessionComplete' && !changed) {
        changed = true;
        await writeFile(
          join(f.context.request.sourceRoot, 'file'),
          'late change',
        );
      }
      if (method === 'invalidate') {
        f.calls.push(method);
        return { state: 'INVALIDATED' };
      }
      return f.rpc(method, params);
    };
    await expect(runRecoveryWorker(rpc)).rejects.toThrow('source_drift');
    expect(f.calls).toContain('invalidate');
    expect(f.calls).not.toContain('finish');
  });
  // 【補足】中断（最初の sessionComplete 失敗）後に再実行すると capture を完了でき、さらにもう一度実行しても
  // 同じ受領結果（receipt）とバイト単位で同一の manifest.json になること（再実行に対する冪等性）。
  // sessions RPC が 3 回を超えて呼ばれている＝ページングが複数回の実行にわたって行われたことも確認する。
  it('resumes a paginated capture and produces the same pinned manifest without authority writes', async () => {
    const f = await fixture();
    f.interrupt();
    await expect(runRecoveryWorker(f.rpc)).rejects.toThrow(
      'injected_io_failure',
    );
    expect(f.calls).not.toContain('finish');
    const receipt = await runRecoveryWorker(f.rpc);
    const original = await readFile(
      join(f.context.request.bundleRoot, '.w1-recovery/manifest.json'),
    );
    expect(await runRecoveryWorker(f.rpc)).toEqual(receipt);
    expect(
      await readFile(
        join(f.context.request.bundleRoot, '.w1-recovery/manifest.json'),
      ),
    ).toEqual(original);
    expect(
      f.calls.filter((call) => call === 'sessions').length,
    ).toBeGreaterThan(3);
    expect(f.calls).not.toContain('transaction');
    expect(f.calls).not.toContain('resource');
  });

  // 【補足】capture 後に元ワークスペースを失っても、封印済み（sealed）バンドルだけで verify が成功すること。
  // 内容検証（contentVerified=true）と権限側との互換性（authorityCompatible。fixture の finish は capture 時のみ true）
  // は別々に報告される。その後バンドル内のファイルを改ざんすると bundle_entry_mismatch で失敗すること。
  it('checks sealed content after source loss and keeps compatibility separate', async () => {
    const f = await fixture();
    const captured = (await runRecoveryWorker(f.rpc)) as {
      manifestDigest: string;
    };
    f.context.capture = {
      operationId: f.context.request.operationId,
      manifestDigest: captured.manifestDigest,
    };
    f.context.request.operationId = '00000000-0000-4000-8000-000000000003';
    f.context.mode = 'verify';
    await rm(f.context.request.sourceRoot, { recursive: true });
    const receipt = (await runRecoveryWorker(f.rpc)) as {
      result: Record<string, unknown>;
    };
    expect(receipt.result).toMatchObject({
      contentVerified: true,
      authorityCompatible: false,
      activation: false,
      sessionCount: 35,
    });
    await writeFile(
      join(f.context.request.bundleRoot, 'workspace/file'),
      'corrupted',
    );
    await expect(runRecoveryWorker(f.rpc)).rejects.toThrow(
      'bundle_entry_mismatch',
    );
  });

  // 【補足】manifest.json を別内容（'{}'）に差し替えると、親（Java 側の SQL に記録された受領情報）が持つ
  // manifestDigest と一致しないため bundle_manifest_mismatch で拒否されること。
  // バンドル内で自己完結的に整合していても、親が記録したダイジェストを正とする。
  it('refuses a self-consistent replaced manifest that does not match the SQL receipt', async () => {
    const f = await fixture();
    const captured = (await runRecoveryWorker(f.rpc)) as {
      manifestDigest: string;
    };
    f.context.capture = {
      operationId: f.context.request.operationId,
      manifestDigest: captured.manifestDigest,
    };
    f.context.mode = 'verify';
    await writeFile(
      join(f.context.request.bundleRoot, '.w1-recovery/manifest.json'),
      '{}\n',
    );
    await expect(runRecoveryWorker(f.rpc)).rejects.toThrow(
      'bundle_manifest_mismatch',
    );
  });

  // 【補足】標準入出力 RPC（createRecoveryRpc）の単体検証。PassThrough ストリーム 2 本で親を模倣し、
  // 要求 ID + 1 という誤った ID の応答を返すと unexpected_recovery_response で拒否されること
  // （応答の取り違えを防ぐための ID 対応付けの確認）。
  it('correlates one bounded pipe response and rejects wrong IDs', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const rpc = createRecoveryRpc(input, output);
    output.on('data', (bytes: Buffer) => {
      const request = JSON.parse(bytes.toString()) as { id: number };
      input.write(`${JSON.stringify({ id: request.id + 1, result: {} })}\n`);
    });
    await expect(rpc('context', {})).rejects.toThrow(
      'unexpected_recovery_response',
    );
    input.end();
    output.end();
  });
});
