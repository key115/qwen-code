/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージドエージェントサーバー（Java、packages/managed-agent-server）が
// ワークスペースの「リカバリーバンドル」（ワークスペースのファイル・ファイル履歴・セッションのジャーナル等の
// 検証済みスナップショット）を作成（capture）または検証（verify）するために起動する子プロセスの本体。
// - 起動経路: Java 側の adapters/.../workspace/LocalRecoveryWorker.java が
//   `node <cli> --workspace-recovery-worker` を実行し、packages/cli/index.ts（または packages/cli/src/cli.ts）が
//   runWorkspaceRecoveryWorker() を呼ぶ。
// - 通信: 標準入出力上の 1 行 1 JSON の RPC（このワーカーが要求を出し、親（Java）が応答する逆向き RPC）。
//   メソッド例: context / sessions / transaction / resource / asset / assetLookup / assetPage /
//   sessionComplete / invalidate / finish / failure。
// - ファイル操作は ./workspace-recovery-bundle.ts（LocalRecoveryBundle）、
//   セッション単位の整合性検証は ./workspace-recovery-session.ts（verifyRecoverySession）が担う。
// 失敗時は短いエラーコード（英小文字・数字・_）を親へ通知し、終了コード 1 で終わる。

import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { Readable, Writable } from 'node:stream';
import {
  parseStoredTransaction,
  type StoredTransaction,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  LocalRecoveryBundle,
  UnsupportedSourceEntryError,
  recoveryDigest,
  recoveryJson,
  type BundleIndex,
  type RecoveryRpc,
} from './workspace-recovery-bundle.js';
import {
  verifyRecoverySession,
  type RecoverySessionSource,
  type RecoverySessionIO,
} from './workspace-recovery-session.js';

// 【補足】親から `context` RPC で受け取る、今回のリカバリー操作の全体情報。
// - mode: 'capture'（バンドル作成）か 'verify'（作成済みバンドルの検証）。
// - request: 操作 ID、テナント/ストレージ ID、元ワークスペース（sourceRoot）、バンドル出力先（bundleRoot）、
//   ファイル履歴ディレクトリ（fileHistoryRoot）など。
// - migration: ワークスペース移行時のみ。移行先ルートと、移行先に置かれるマーカーファイルの期待値。
// - sourceDigest / sessionCount: 親が把握しているセッション集合のダイジェストと件数（最後に突き合わせる）。
// - capture: verify 時に、検証対象となる封印（seal）済み capture の操作 ID とマニフェストのダイジェスト。
interface RecoveryContext {
  protocol: 'workspace-recovery/1';
  mode: 'capture' | 'verify';
  request: {
    operationId: string;
    tenantId: string;
    storageId: string;
    sourceRoot: string;
    bundleRoot: string;
    fileHistoryRoot: string;
    fenceOperationId: string;
    mountRevision: number;
  };
  migration?: {
    targetRoot: string;
    targetMarker: { digest: string; byteLength: number };
  };
  registration: Record<string, unknown>;
  sourceDigest: string;
  sessionCount: number;
  capture: null | { operationId: string; manifestDigest: string };
}
// 【補足】`sessions` RPC で得るセッション 1 件分。sourceJson（元の JSON 文字列）とそのダイジェスト、
// および解析済みの source を持ち、sources() で三者が一致するか検証する。
interface SourceRow {
  sessionId: string;
  sourceDigest: string;
  sourceJson: string;
  source: RecoverySessionSource;
}

// 【補足】標準入出力を使った同期的（1 度に 1 要求）な RPC クライアントを作る。
// 処理の流れ:
//   1. 連番 id を付けた `{"id","method","params"}` を 1 行の JSON として output に書く。
//   2. input から改行（バイト値 10 = '\n'）が来るまで読み溜める（24 MiB を超えたら異常として中断）。
//   3. 応答の id が要求と一致し、余分なデータが残っていないことを確認する。
//   4. error があればそのコードを例外にし、result が無ければ不正応答として例外にする。
// busy フラグで同時呼び出しを禁止している（応答に順序以外の対応付けが無いため、並行すると取り違える）。
// 呼び出し元: runWorkspaceRecoveryWorker()（process.stdin / process.stdout を渡す）。
export function createRecoveryRpc(
  input: Readable,
  output: Writable,
): RecoveryRpc {
  const iterator = input[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  let id = 0;
  let busy = false;
  return async (method, params) => {
    if (busy) throw new Error('concurrent_recovery_request');
    busy = true;
    try {
      const requestId = ++id;
      await new Promise<void>((accept, reject) => {
        output.write(
          `${JSON.stringify({ id: requestId, method, params })}\n`,
          (error) => (error ? reject(error) : accept()),
        );
      });
      while (!pending.includes(10)) {
        const chunk = await iterator.next();
        if (chunk.done) throw new Error('recovery_parent_closed');
        pending = Buffer.concat([
          pending,
          Buffer.from(chunk.value as Uint8Array),
        ]);
        if (pending.length > 24 * 1024 * 1024)
          throw new Error('recovery_response_too_large');
      }
      const end = pending.indexOf(10);
      const response = JSON.parse(
        pending.subarray(0, end).toString('utf8'),
      ) as { id?: unknown; error?: { code?: unknown }; result?: unknown };
      pending = pending.subarray(end + 1);
      if (response.id !== requestId || pending.length !== 0)
        throw new Error('unexpected_recovery_response');
      if (response.error)
        throw new Error(
          typeof response.error.code === 'string'
            ? response.error.code
            : 'recovery_rpc_failed',
        );
      if (!Object.hasOwn(response, 'result'))
        throw new Error('invalid_recovery_response');
      return response.result;
    } finally {
      busy = false;
    }
  };
}

// 【補足】親から受け取った Base64 文字列をデコードし、厳密に検証する。
// サイズ上限（16 MiB / Base64 で 24 MiB）、正規形の Base64 であること（再エンコードで一致）、
// 長さと SHA-256 ダイジェストが期待値と一致することを確認する。破損・改ざんデータをバンドルに入れないため。
function decoded(value: string, digest: string, byteLength: number): Buffer {
  if (
    !Number.isSafeInteger(byteLength) ||
    byteLength < 0 ||
    byteLength > 16 * 1024 * 1024 ||
    value.length > 24 * 1024 * 1024
  )
    throw new Error('resource_limit_exceeded');
  const bytes = Buffer.from(value, 'base64');
  if (
    bytes.toString('base64') !== value ||
    bytes.length !== byteLength ||
    recoveryDigest(bytes) !== digest
  )
    throw new Error('source_digest_mismatch');
  return bytes;
}

// 【補足】セッション一覧をページング（1 ページ最大 32 件）で取得する非同期ジェネレーター（async function*）。
// `for await (const row of sources(rpc))` で 1 件ずつ取り出せる（Java の Iterator を非同期にしたもの）。
// セッション ID が昇順で重複しないこと、sourceJson のダイジェストと内容が一致すること、
// 次ページのカーソルが最後の ID と一致することを検証し、不整合なら例外にする。
async function* sources(rpc: RecoveryRpc): AsyncGenerator<SourceRow> {
  let afterSessionId: string | null = null;
  let previous = '';
  do {
    const page = (await rpc('sessions', { afterSessionId })) as {
      sessions: SourceRow[];
      nextSessionId: string | null;
    };
    if (!Array.isArray(page.sessions) || page.sessions.length > 32)
      throw new Error('invalid_session_page');
    for (const row of page.sessions) {
      if (
        row.sessionId <= previous ||
        row.sessionId !== row.source.sessionId ||
        recoveryDigest(row.sourceJson) !== row.sourceDigest ||
        recoveryJson(JSON.parse(row.sourceJson)) !== recoveryJson(row.source)
      )
        throw new Error('invalid_session_source');
      previous = row.sessionId;
      yield row;
    }
    if (page.nextSessionId !== null && page.nextSessionId !== previous)
      throw new Error('invalid_session_cursor');
    afterSessionId = page.nextSessionId;
  } while (afterSessionId !== null);
}

// 【補足】verifyRecoverySession（workspace-recovery-session.ts）に渡す I/O 実装を、1 セッション分作る。
// capture モードと verify モードで振る舞いが対になっている:
//   - capture: 親から RPC でデータ（トランザクション・リソース・公開オブジェクト等）を取得し、
//     本体を bundle.blob() で authority/objects/<sha256> に保存、メタデータを bundle.asset() で親に記録する。
//   - verify: bundle.lookup() で記録済みメタデータを引き、bundle.readBlob() でバンドル上の実ファイルを読んで
//     ダイジェストを検証し、同じメタデータを asset() で再登録（一致確認）する。
// どちらのモードでも verifyRecoverySession からは同じデータが見えるので、検証ロジックを共通化できる。
function sessionIO(
  row: SourceRow,
  bundle: LocalRecoveryBundle,
  rpc: RecoveryRpc,
): RecoverySessionIO {
  const sessionId = row.sessionId;
  return {
    async *transactions() {
      for (
        let revision = 1;
        revision <= (row.source.head?.journalRevision ?? 0);
        revision++
      ) {
        let transaction: StoredTransaction;
        if (bundle.mode === 'capture') {
          transaction = parseStoredTransaction(
            await rpc('transaction', { sessionId, revision }),
          );
          const bytes = decoded(
            transaction.recordBytesBase64,
            transaction.recordDigest,
            transaction.byteLength,
          );
          const path = await bundle.blob(bytes);
          // 【補足】分割代入の残余（...metadata）で、巨大な Base64 本体だけを除いたメタデータを作る。
          // 本体は blob として別ファイルに保存済みなので、asset には path だけを記録する。
          const { recordBytesBase64: _bytes, ...metadata } = transaction;
          await bundle.asset('transaction', [sessionId, String(revision)], {
            type: 'transaction',
            sessionId,
            revision,
            transaction: { ...metadata, recordEncoding: 'identity' },
            path,
          });
        } else {
          const saved = await bundle.lookup(
            'transaction',
            sessionId,
            String(revision),
          );
          const metadata = saved['transaction'] as Omit<
            StoredTransaction,
            'recordBytesBase64'
          >;
          const bytes = await bundle.readBlob(
            saved['path'],
            metadata.recordDigest,
            metadata.byteLength,
          );
          transaction = parseStoredTransaction({
            ...metadata,
            recordBytesBase64: bytes.toString('base64'),
          });
          await bundle.asset(
            'transaction',
            [sessionId, String(revision)],
            saved,
          );
        }
        if (transaction.journalRevision !== revision)
          throw new Error('journal_revision_mismatch');
        yield transaction;
      }
    },
    async read(ref) {
      if (bundle.mode === 'capture') {
        const resource = (await rpc('resource', { sessionId, ref })) as {
          ref: typeof ref;
          bytesBase64: string;
        };
        if (recoveryJson(resource.ref) !== recoveryJson(ref))
          throw new Error('reference_conflict');
        const bytes = decoded(resource.bytesBase64, ref.digest, ref.byteLength);
        const path = await bundle.blob(bytes);
        await bundle.asset('resource', [sessionId, ref.resourceId], {
          type: 'resource',
          sessionId,
          ref,
          path,
        });
        return bytes;
      }
      const saved = await bundle.lookup('resource', sessionId, ref.resourceId);
      if (recoveryJson(saved['ref']) !== recoveryJson(ref))
        throw new Error('reference_conflict');
      const bytes = await bundle.readBlob(
        saved['path'],
        ref.digest,
        ref.byteLength,
      );
      await bundle.asset('resource', [sessionId, ref.resourceId], saved);
      return bytes;
    },
    async enqueue(ref) {
      await rpc('enqueueRef', { sessionId, ref });
    },
    async nextReference() {
      return (await rpc('nextRef', { sessionId })) as Awaited<
        ReturnType<RecoverySessionIO['nextReference']>
      >;
    },
    async completeReference(ref) {
      await rpc('completeRef', { sessionId, ref });
    },
    async publicationReceipt(params) {
      const identity = [
        sessionId,
        params.executionCallId,
        String(params.sequence),
      ];
      if (bundle.mode === 'capture') {
        const receipt = (await rpc('publicationReceipt', params)) as Awaited<
          ReturnType<RecoverySessionIO['publicationReceipt']>
        >;
        await bundle.asset('publicationReceipt', identity, {
          type: 'publicationReceipt',
          sessionId,
          request: params,
          receipt,
        });
        return receipt;
      }
      const saved = await bundle.lookup('publicationReceipt', ...identity);
      if (recoveryJson(saved['request']) !== recoveryJson(params))
        throw new Error('publication_receipt_mismatch');
      await bundle.asset('publicationReceipt', identity, saved);
      return saved['receipt'] as Awaited<
        ReturnType<RecoverySessionIO['publicationReceipt']>
      >;
    },
    async publicationObject(params) {
      const identity = [sessionId, params.publicationId, params.slotKey];
      if (bundle.mode === 'capture') {
        const object = (await rpc('publicationObject', params)) as Awaited<
          ReturnType<RecoverySessionIO['publicationObject']>
        >;
        const bytes = decoded(
          object.bytesBase64,
          object.digest,
          object.byteLength,
        );
        const path = await bundle.blob(bytes);
        const { bytesBase64: _bytes, ...metadata } = object;
        await bundle.asset('publicationObject', identity, {
          type: 'publicationObject',
          sessionId,
          publicationId: params.publicationId,
          object: metadata,
          path,
        });
        return object;
      }
      const saved = await bundle.lookup('publicationObject', ...identity);
      const metadata = saved['object'] as Omit<
        Awaited<ReturnType<RecoverySessionIO['publicationObject']>>,
        'bytesBase64'
      >;
      const bytes = await bundle.readBlob(
        saved['path'],
        metadata.digest,
        metadata.byteLength,
      );
      await bundle.asset('publicationObject', identity, saved);
      return { ...metadata, bytesBase64: bytes.toString('base64') };
    },
    async verifyBackup(params) {
      await bundle.backup(params.ownerSessionId, params.backupFileName);
    },
  };
}

// 【補足】リカバリーワーカーのメイン処理。処理の流れ:
//   1. `context` を取得して検証し、LocalRecoveryBundle を初期化（ルートの重なり・不正パスを検査）。
//   2. 移行（migration）時は QWEN_HOME 環境とファイル履歴ディレクトリの位置が一致するか確認。
//   3. verify ならマニフェストを読み込んで context と突き合わせ、capture ならワークスペース全体を
//      バンドルの workspace/ と比較・記録（compareTree）。
//   4. 全セッションについて、ファイル履歴の比較（capture 時）と verifyRecoverySession による検証を行い、
//      sessions.ndjson を書き出す（verify 時は内容のハッシュ・件数をマニフェストと照合）。
//   5. セッション集合のダイジェスト・件数が親の期待値と一致するか確認。
//   6. capture 時は元ファイルを再確認（recheck）し、作業中に変化していないこと（source_drift でないこと）を確かめる。
//      移行時は移行元・移行先ツリーを verifyMigrationTree で検証し、ファイル履歴も再確認する。
//   7. census() でバンドル内の全エントリが記録済み asset と一致するか数え上げ、assets.ndjson を書き出す/照合する。
//   8. capture 時はマニフェストを書き出し、最後に `finish` を RPC して結果を返す。
// 元ワークスペースが作業中に変わった（source_drift）等の場合、capture 中なら `invalidate` を通知してから再送出する。
export async function runRecoveryWorker(rpc: RecoveryRpc): Promise<unknown> {
  let capturing = false;
  try {
    const context = (await rpc('context', {})) as RecoveryContext;
    capturing = context.mode === 'capture';
    if (
      context.protocol !== 'workspace-recovery/1' ||
      !['capture', 'verify'].includes(context.mode) ||
      !/^[0-9a-f-]{36}$/.test(context.request.operationId)
    )
      throw new Error('invalid_recovery_context');
    const bundle = new LocalRecoveryBundle(
      context.request.bundleRoot,
      context.request.operationId,
      context.mode,
      rpc,
    );
    await bundle.initialize(
      context.request.sourceRoot,
      context.request.fileHistoryRoot,
    );
    // 【補足】移行時は、このプロセスの ~/.qwen（QWEN_HOME で明示された絶対パス）が実パスであり、
    // その配下の file-history が context の fileHistoryRoot と同じ場所であることを要求する。
    // Windows / macOS はファイルシステムが通常大文字小文字を区別しないため、比較も区別しない。
    if (context.migration) {
      const home = Storage.getGlobalQwenDir()
        .replace(/\/+/g, '/')
        .replace(/(.+)\/$/, '$1');
      const samePath = (left: string, right: string) =>
        process.platform === 'win32' || process.platform === 'darwin'
          ? left.toLowerCase() === right.toLowerCase()
          : left === right;
      if (
        !process.env['QWEN_HOME'] ||
        !isAbsolute(process.env['QWEN_HOME']) ||
        !samePath(await realpath(home), home) ||
        !samePath(
          join(home, 'file-history'),
          context.request.fileHistoryRoot,
        ) ||
        !samePath(
          await realpath(context.request.fileHistoryRoot),
          context.request.fileHistoryRoot,
        )
      )
        throw new Error('migration_history_environment_mismatch');
    }
    let manifest: Record<string, unknown> | undefined;
    if (context.mode === 'verify') {
      if (!context.capture) throw new Error('capture_not_sealed');
      manifest = await bundle.readManifest(context.capture.manifestDigest);
      if (
        manifest['provider'] !== 'local-workspace-bundle/1' ||
        manifest['captureOperationId'] !== context.capture.operationId ||
        manifest['sourceDigest'] !== context.sourceDigest ||
        recoveryJson(manifest['registration']) !==
          recoveryJson(context.registration)
      )
        throw new Error('bundle_manifest_mismatch');
    } else await bundle.compareTree(context.request.sourceRoot, 'workspace');
    const sourceHash = createHash('sha256');
    let sessionCount = 0;
    // 【補足】セッションを 1 件ずつ検証しながら、sessions.ndjson の 1 行（sourceJson + 改行）を生成するジェネレーター。
    // capture では publish() がこれを消費してファイルに書き、verify ではバイト数と件数を数えてマニフェストの索引と照合する
    // （verifyRecoverySession による検証と sessionComplete の通知はどちらのモードでも行われる）。
    const sessionChunks = async function* () {
      for await (const row of sources(rpc)) {
        if (context.mode === 'capture')
          await bundle.history(row.sessionId, context.request.fileHistoryRoot);
        const summary = await verifyRecoverySession(
          row.source,
          sessionIO(row, bundle, rpc),
          context.migration ? 'migration' : 'recovery',
        );
        await rpc('sessionComplete', { sessionId: row.sessionId, summary });
        const bytes = Buffer.from(`${row.sourceJson}\n`);
        sourceHash.update(bytes);
        sessionCount++;
        yield bytes;
      }
    };
    let sessionsIndex: BundleIndex;
    if (context.mode === 'capture')
      sessionsIndex = await bundle.publish(
        '.w1-recovery/sessions.ndjson',
        sessionChunks(),
      );
    else {
      let byteLength = 0;
      for await (const bytes of sessionChunks()) byteLength += bytes.length;
      sessionsIndex = manifest!['sessions'] as BundleIndex;
      if (
        sessionsIndex.byteLength !== byteLength ||
        sessionsIndex.count !== sessionCount
      )
        throw new Error('bundle_index_mismatch');
      await bundle.checkIndex(sessionsIndex);
    }
    if (
      sourceHash.digest('hex') !== context.sourceDigest ||
      sessionCount !== context.sessionCount ||
      sessionsIndex.digest !== context.sourceDigest
    )
      throw new Error('source_set_mismatch');
    if (context.mode === 'capture') {
      await bundle.recheckTree(context.request.sourceRoot, 'workspace');
      for await (const row of sources(rpc)) {
        await bundle.recheckHistory(
          row.sessionId,
          context.request.fileHistoryRoot,
        );
      }
    }
    if (context.migration) {
      await bundle.verifyMigrationTree(context.request.sourceRoot, 'workspace');
      await bundle.verifyMigrationTree(
        context.migration.targetRoot,
        'workspace',
        context.migration.targetMarker,
      );
      for await (const row of sources(rpc)) {
        await bundle.recheckHistory(
          row.sessionId,
          context.request.fileHistoryRoot,
        );
      }
    }
    const entries = await bundle.census();
    // 【補足】親に記録された asset を全ページ取得し、assets.ndjson の各行を生成する。
    // verify 時は各 asset を親へ再送（`asset` RPC）して、検証側の記録にも反映させる。
    const assetChunks = async function* () {
      let afterKey: string | null = null;
      do {
        const page = (await rpc('assetPage', { afterKey })) as {
          assets: Array<{ key: string; metadata: unknown }>;
          nextKey: string | null;
        };
        for (const asset of page.assets) {
          if (context.mode === 'verify') await rpc('asset', asset);
          yield Buffer.from(`${recoveryJson({ version: 1, ...asset })}\n`);
        }
        afterKey = page.nextKey;
      } while (afterKey !== null);
    };
    let assetsIndex: BundleIndex;
    if (context.mode === 'capture')
      assetsIndex = await bundle.publish(
        '.w1-recovery/assets.ndjson',
        assetChunks(),
      );
    else {
      const hash = createHash('sha256');
      let byteLength = 0;
      let count = 0;
      for await (const bytes of assetChunks()) {
        hash.update(bytes);
        byteLength += bytes.length;
        count++;
      }
      assetsIndex = manifest!['assets'] as BundleIndex;
      if (
        assetsIndex.digest !== hash.digest('hex') ||
        assetsIndex.byteLength !== byteLength ||
        assetsIndex.count !== count
      )
        throw new Error('bundle_index_mismatch');
      await bundle.checkIndex(assetsIndex);
    }
    let manifestDigest: string;
    if (context.mode === 'capture') {
      manifest = {
        version: 1,
        provider: 'local-workspace-bundle/1',
        tenantId: context.request.tenantId,
        storageId: context.request.storageId,
        captureOperationId: context.request.operationId,
        registration: context.registration,
        fenceOperationId: context.request.fenceOperationId,
        mountRevision: context.request.mountRevision,
        sourceDigest: context.sourceDigest,
        sessionCount,
        sessions: sessionsIndex,
        assets: assetsIndex,
        activation: false,
      };
      manifestDigest = (
        await bundle.publish(
          '.w1-recovery/manifest.json',
          (async function* () {
            yield Buffer.from(`${recoveryJson(manifest)}\n`);
          })(),
        )
      ).digest;
    } else manifestDigest = context.capture!.manifestDigest;
    // 【補足】マニフェスト等の書き込み後に再度 census() し、最終状態のバンドルに未宣言のファイルが無いことを確認する。
    await bundle.census();
    return await rpc('finish', {
      manifestDigest,
      result: {
        contentVerified: true,
        activation: false,
        sessionCount,
        entries,
        assets: assetsIndex.count,
        provider: 'local-workspace-bundle/1',
      },
    });
  } catch (error) {
    if (
      capturing &&
      error instanceof Error &&
      (error.message === 'source_drift' ||
        error instanceof UnsupportedSourceEntryError)
    )
      await rpc('invalidate', { code: error.message });
    throw error;
  }
}

// 【補足】`--workspace-recovery-worker` のエントリポイント（packages/cli/index.ts と packages/cli/src/cli.ts から呼ばれる）。
// 失敗時はエラーメッセージがそのままコード形式（/^[a-z0-9_]{1,64}$/）ならそれを、
// OS エラー（errno コード付き）なら bundle_io_failed、それ以外なら protocol_validation_failed を
// `failure` RPC で親へ通知し、標準エラーに詳細を出して終了コードを 1 にする。
export async function runWorkspaceRecoveryWorker(): Promise<void> {
  const rpc = createRecoveryRpc(process.stdin, process.stdout);
  try {
    await runRecoveryWorker(rpc);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'recovery_worker_failed';
    const code = /^[a-z0-9_]{1,64}$/.test(message)
      ? message
      : (error as NodeJS.ErrnoException).code
        ? 'bundle_io_failed'
        : 'protocol_validation_failed';
    await rpc('failure', { code }).catch(() => undefined);
    const detail =
      error instanceof UnsupportedSourceEntryError
        ? ` (${error.reason} at ${JSON.stringify(error.entryPath)})`
        : '';
    process.stderr.write(`${code}: ${message}${detail}\n`);
    process.exitCode = 1;
  } finally {
    process.stdin.destroy();
  }
}
