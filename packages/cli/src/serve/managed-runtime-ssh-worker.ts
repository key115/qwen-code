/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SSH 接続先ノード上で動く Managed Runtime ワーカー（SSH 版）のエントリーポイントと、
// その退役（retirement）用 HTTP ルートを提供する。
// - runManagedRuntimeBootstrapWorker(): `qwen managed-runtime-bootstrap-worker <状態ディレクトリ>`
//   （packages/cli/src/cli.ts で振り分け）として起動される。起動元は managed-runtime-bootstrap.ts の
//   ensure 操作（ワーカープロセスを 1 回だけ spawn する処理）。
// - ManagedSshRuntime: 退役ルート（SSH_RETIRE_PATH）を managed-runtime-attestation-worker.ts の
//   startManagedRuntimeAttestationWorker() 内で Express アプリに登録してもらう。
// 状態ディレクトリ内のファイル（pid.json / ready.json / stop.json / clean.json / shell-ledger.json）で
// ホスト側（managed-runtime-bootstrap.ts の observe/stop）と状態をやり取りする。

import path from 'node:path';
import { access } from 'node:fs/promises';
import type { Application } from 'express';
import { getCliVersion } from '../utils/version.js';
import {
  authorizeManagedRuntime,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  nameManagedRuntimeIncarnation,
} from './managed-runtime-attestation-contract.js';
import type { ManagedContextBoot } from './managed-context-envelope.js';
import { ManagedRuntimeLedger } from './managed-runtime-ledger.js';
import type { ManagedToolExecutor } from './managed-runtime-tool-executor.js';
import {
  SSH_RETIRE_PATH,
  readSshPrivateJson,
  readSshRuntimeRecord,
  sshCleanProof,
  sshResourcePath,
  verifySshStorage,
  writeSshPrivateJson,
  type SshRuntimeRecord,
} from './managed-runtime-bootstrap.js';

// 【補足】SSH ワーカー 1 つ分の状態（起動記録・台帳）と退役処理を持つクラス。
// - route: 退役 API のメソッドとパス。attestation ワーカーが ready 情報（sshRoute）として公開する。
// - finished: 退役の応答を返し終えたら解決する Promise。runManagedRuntimeBootstrapWorker() がこれを待って終了する。
// - retirement: 実行中/完了済みの退役処理。再試行リクエストが来ても同じ処理を共有する（成功結果も再利用）。
export class ManagedSshRuntime {
  readonly route = { method: 'POST', path: SSH_RETIRE_PATH };
  readonly finished: Promise<void>;
  // 【補足】`!`（definite assignment assertion）は「コンストラクタ内で必ず代入される」と
  // コンパイラに伝える記法。Promise の executor 内で代入するため、TypeScript には代入が見えない。
  private finish!: () => void;
  private retirement?: Promise<unknown>;

  constructor(
    readonly record: SshRuntimeRecord,
    readonly ledger: ManagedRuntimeLedger,
  ) {
    this.finished = new Promise((resolve) => {
      this.finish = resolve;
    });
  }

  // 【補足】登録済みストレージの身元とマーカーが変わっていないか再検証する（差し替え検知）。
  verifyStorage(): Promise<void> {
    return verifySshStorage(this.record.identity, this.record.marker);
  }

  // 【補足】退役ルートを登録する。ミドルウェアの順: キャッシュ禁止 → Bearer 認証 → 世代 ID ヘッダー付与 →
  // JSON 本体（16 KiB 上限）の解析 → ハンドラー。ハンドラーの処理手順:
  // 1. 本体が { protocolVersion: 1, resourceId: 自分のリソース ID, retirementId: 文字列 } の 3 キーだけか検証
  // 2. ホストが先に書いた stop.json の retirementId と一致するか確認（別の退役要求との衝突を拒否）
  // 3. ストレージを再検証し、executor.sealAdmission() で新規ツール呼び出しの受け付けを封鎖
  // 4. executor.retireSsh() で実行中の作業が無いことを確かめて退役し、再検証後に clean.json（クリーン証明）を書く
  // 5. 証明を返し、応答の送信完了（finish/close）で finished を解決する
  // どこかで失敗したら 409 と retryable: true を返す（ホストが再試行する）。
  register(
    app: Application,
    boot: ManagedContextBoot,
    executor: ManagedToolExecutor,
  ): void {
    app.post(
      this.route.path,
      managedRuntimeNoStore,
      authorizeManagedRuntime(boot),
      nameManagedRuntimeIncarnation(boot),
      managedRuntimeJsonBody(16 * 1024),
      async (req, res) => {
        try {
          const body: unknown = req.body;
          if (!body || typeof body !== 'object' || Array.isArray(body))
            throw new Error('Invalid retirement.');
          const request = body as Record<string, unknown>;
          if (
            Object.keys(request).length !== 3 ||
            request['protocolVersion'] !== 1 ||
            request['resourceId'] !== this.record.resourceId ||
            typeof request['retirementId'] !== 'string'
          )
            throw new Error('Invalid retirement.');
          const retirementId = request['retirementId'];
          const directory = sshResourcePath(this.record);
          const stop = await readSshPrivateJson(
            path.join(directory, 'stop.json'),
          );
          if (JSON.stringify(stop) !== JSON.stringify({ retirementId }))
            throw new Error('Retirement claim conflicts.');
          await this.verifyStorage();
          executor.sealAdmission(retirementId);
          this.retirement ??= (async () => {
            await executor.retireSsh(retirementId);
            await this.verifyStorage();
            const proof = sshCleanProof(
              this.record,
              retirementId,
              new Date().toISOString(),
            );
            await writeSshPrivateJson(
              path.join(directory, 'clean.json'),
              proof,
            );
            return proof;
          })().catch((error: unknown) => {
            // 【補足】失敗した退役は保持せず、次のリクエストで最初からやり直せるようにする。
            this.retirement = undefined;
            throw error;
          });
          const proof = await this.retirement;
          res.once('finish', this.finish);
          res.once('close', this.finish);
          res.json({
            protocolVersion: 1,
            ok: true,
            result: { cleanProof: proof },
          });
        } catch {
          res.status(409).json({
            protocolVersion: 1,
            ok: false,
            error: {
              code: 'ssh_runtime_retirement_unverified',
              message: 'Original Runtime retirement is unverified.',
              retryable: true,
            },
          });
        }
      },
    );
  }
}

// 【補足】SSH ワーカープロセスの本体。処理手順:
// 1. 状態ディレクトリの起動記録（intent.json）を読み、固定（pin）された qwen のバージョンと一致するか確認
// 2. ストレージを検証し、自分の PID を pid.json に書く
// 3. stop.json が既にあれば（退役が先行していれば）起動を中止する（フェンシング）
// 4. ランチャー用の環境変数を除去し、Shell のプロセスグループを記録する台帳（shell-ledger.json）を作る
// 5. attestation ワーカー（HTTP サーバー）を起動し、再度 stop.json を確認してから ready.json を書く
// 6. 退役完了（runtime.finished）か SIGINT/SIGTERM まで待ち、サーバーを閉じて終了する
export async function runManagedRuntimeBootstrapWorker(
  directory: string,
): Promise<void> {
  const record = await readSshRuntimeRecord(directory);
  if (record.expectedQwenVersion !== (await getCliVersion()))
    throw new Error('Pinned Qwen version changed before Runtime startup.');
  await verifySshStorage(record.identity, record.marker);
  await writeSshPrivateJson(path.join(directory, 'pid.json'), {
    pid: process.pid,
  });
  // 【補足】stop.json の有無で退役が始まっているかを判定する。ENOENT（ファイル無し）以外のエラーは投げる。
  const closing = async () => {
    try {
      await access(path.join(directory, 'stop.json'));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  };
  if (await closing())
    throw new Error('Runtime startup was fenced by retirement.');
  // Launcher metadata is private to the worker, never Shell environment.
  // ランチャーのメタデータはワーカー専用であり、Shell の環境には決して渡さない。
  // 【補足】process.env から削除しておくと、以後ワーカーが起動する Shell コマンドに継承されない。
  for (const key of Object.keys(process.env)) {
    if (
      key.startsWith('QWEN_MANAGED_') ||
      key === 'NODE_OPTIONS' ||
      key === 'NODE_PATH'
    )
      delete process.env[key];
  }
  // 【補足】pgid に自分の PID を使うのは、managed-runtime-bootstrap.ts が detached: true で spawn し、
  // ワーカーが自分のプロセスグループのリーダーになっているため。uptimeMs は OS 起動からの経過時間（ブート時計）で、
  // 台帳側（managed-runtime-ledger.ts の recordAgeMs）が壁時計の飛びに左右されずに記録の年齢を測るのに使う。
  const ledger = ManagedRuntimeLedger.create({
    workFile: path.join(directory, 'shell-ledger.json'),
    worker: {
      pid: process.pid,
      pgid: process.pid,
      incarnation: record.boot.runtimeIncarnation,
      startedAt: Date.now(),
      uptimeMs: (await import('node:os')).uptime() * 1000,
    },
  });
  ledger.watch();
  const runtime = new ManagedSshRuntime(record, ledger);
  // 【補足】HTTP スタック等の重いモジュールは動的 import で必要になってから読み込む。
  const { startManagedRuntimeAttestationWorker } = await import(
    './managed-runtime-attestation-worker.js'
  );
  const { ManagedShellPublisherRegistry } = await import(
    './managed-shell-publisher.js'
  );
  const worker = await startManagedRuntimeAttestationWorker(
    record.boot,
    undefined,
    new ManagedShellPublisherRegistry(),
    false,
    runtime,
  );
  // 【補足】サーバー起動中に退役が始まった場合は ready.json を書かずに閉じる。
  if (await closing()) {
    await worker.close();
    throw new Error('Runtime startup was fenced by retirement.');
  }
  await writeSshPrivateJson(path.join(directory, 'ready.json'), worker.ready);
  const interrupted = new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await Promise.race([runtime.finished, interrupted]);
  await worker.close();
}
