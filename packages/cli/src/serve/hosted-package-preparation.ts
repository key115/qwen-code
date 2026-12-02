/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted ハーネスの内部 HTTP API として、マネージドパッケージ
// （拡張機能アーカイブや MCP レシピ）の「準備（prepare）・プレビュー（preview）・検査（inspect）」ルートを
// Express アプリに登録する。アップロードされたバイト列を一時ディレクトリに受け取り、core の
// managed-package-import.ts（prepareManagedPackageImport / inspectManagedPackageArchive）で検証・変換する。
// prepare の結果（package.tar.gz）は一定時間（TTL 15 分）だけ保持し、同じスコープ（テナント・ワークスペース・
// 操作者）からの GET .../:preparationId/archive で取り出せる。
// 同時実行数・保持数・ディスク使用量に上限を設け、超えると 429 を返す（一時ディスクの枯渇対策）。
// 主な呼び出し元: server.ts（registerHostedPackagePreparation() をサーバー起動時に呼び、戻り値の関数をシャットダウン時に呼ぶ）。
import * as fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Application, Request, RequestHandler, Response } from 'express';
import {
  inspectManagedPackageArchive,
  parseManagedPackageImportMetadata,
  prepareManagedPackageImport,
  type ManagedPackageImportMetadata,
} from '@qwen-code/qwen-code-core/extension/managed-package-import.js';
import {
  MANAGED_PACKAGE_MAX_ARCHIVE_BYTES,
  ManagedPackageCompatibilityError,
} from '@qwen-code/qwen-code-core/extension/managed-package.js';
import { ManagedMcpRecipeError } from '@qwen-code/qwen-code-core/extension/managed-mcp-recipe.js';
import {
  hostedHarnessContractMiddleware,
  type HostedHarnessContract,
} from './hosted-harness-contract.js';

export const HOSTED_PACKAGE_PREPARATION_PREFIX =
  '/internal/hosted-harness/v1/managed-packages';
// 【補足】各種上限: 準備済み成果物の保持期限 15 分、1 リクエストの処理期限 10 分、同時準備 2 件、
// 保持＋準備中で 16 件、保持バイト合計 512MiB、1 リクエストあたりのディスク予約量、一時領域の合計 6GiB。
const TTL_MS = 15 * 60_000;
const DEADLINE_MS = 10 * 60_000;
const MAX_PREPARING = 2;
const MAX_PREPARED = 16;
const MAX_RETAINED_BYTES = 512 * 1024 * 1024;
const INPUT_DISK_RESERVATION =
  2 * 1024 ** 3 + 2 * MANAGED_PACKAGE_MAX_ARCHIVE_BYTES;
const MAX_TEMPORARY_BYTES = 6 * 1024 ** 3;

// 【補足】Scope はリクエスト元の識別（成果物を取り出せるのは同じスコープだけ）、Envelope はそれに
// パッケージ取り込みのメタデータを加えたもの、Artifact は保持中の準備済み成果物の管理情報。
interface Scope {
  tenantId: string;
  workspaceId: string;
  actorKey: string;
}
interface Envelope extends Scope {
  input: ManagedPackageImportMetadata;
}
interface Artifact {
  directory: string;
  scope: string;
  expiresAt: number;
  byteLength: number;
}

// 【補足】値がプレーンなオブジェクトであることを確認するヘルパー。
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid preparation request.');
  return value as Record<string, unknown>;
}

// 【補足】スコープ（tenantId/workspaceId/actorKey）をちょうど 3 キーで検証する。ID は 1〜512 文字で制御文字を含まず、
// actorKey は 64 桁の 16 進（SHA-256 想定）。
function scope(value: unknown): Scope {
  const input = object(value);
  if (
    Object.keys(input).sort().join(',') !== 'actorKey,tenantId,workspaceId' ||
    ![input['tenantId'], input['workspaceId']].every(
      (item) =>
        typeof item === 'string' &&
        item.length > 0 &&
        item.length <= 512 &&
        ![...item].some((character) => character.charCodeAt(0) < 32),
    ) ||
    typeof input['actorKey'] !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(input['actorKey'])
  )
    throw new Error('Invalid preparation scope.');
  return input as unknown as Scope;
}

// 【補足】クエリ文字列 metadata（4096 文字以下の JSON）から Envelope を取り出して検証する。
// 本文はアーカイブのバイト列そのもの（application/octet-stream）なので、メタデータはクエリで渡す設計になっている。
function envelope(req: Request): Envelope {
  if (
    typeof req.query['metadata'] !== 'string' ||
    req.query['metadata'].length > 4096
  )
    throw new Error('Invalid preparation metadata.');
  const input = object(JSON.parse(req.query['metadata']));
  if (
    Object.keys(input).sort().join(',') !==
    'actorKey,input,tenantId,workspaceId'
  )
    throw new Error('Invalid preparation metadata.');
  return {
    ...scope({
      tenantId: input['tenantId'],
      workspaceId: input['workspaceId'],
      actorKey: input['actorKey'],
    }),
    input: parseManagedPackageImportMetadata(input['input']),
  };
}

// 【補足】スコープを比較用の文字列キーにする（JSON 配列にすることで区切り文字の曖昧さを避ける）。
function scopeKey(input: Scope): string {
  return JSON.stringify([input.tenantId, input.workspaceId, input.actorKey]);
}

// 【補足】リクエスト本文を上限付きでファイルに書き出す。Content-Length の宣言値と、実際に読んだバイト数の両方で
// 上限を確認する。`async function*` は非同期ジェネレーターで、`for await` でストリームのチャンクを順に読みつつ
// 上限超過や中断（AbortSignal）を検出したら例外で止める。flag 'wx' は既存ファイルがあれば失敗、mode 0o600 は所有者のみ読み書き可。
async function receive(
  req: Request,
  file: string,
  limit: number,
  signal: AbortSignal,
): Promise<void> {
  if (!req.is('application/octet-stream'))
    throw new Error('Invalid content type.');
  const declared = req.headers['content-length'];
  if (
    declared !== undefined &&
    (!/^\d+$/u.test(declared) || Number(declared) > limit)
  )
    throw new Error('Input exceeds its limit.');
  let length = 0;
  async function* bounded() {
    for await (const chunk of req) {
      signal.throwIfAborted();
      const bytes = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk as string);
      length += bytes.length;
      if (length > limit) throw new Error('Input exceeds its limit.');
      yield bytes;
    }
  }
  await fs.writeFile(file, bounded(), { flag: 'wx', mode: 0o600, signal });
  signal.throwIfAborted();
}

// 【補足】ルートを登録し、クローズ用の関数を返す。lifecycle.accepting() が false（サーバーの排出中）なら 409、
// beginOperation() は処理中の操作を数えてシャットダウン時に完了を待てるようにするためのフック【推測】。
// 内部状態（artifacts、preparing、retained）はこのクロージャ内の変数として保持される。
export function registerHostedPackagePreparation(
  app: Application,
  contract: HostedHarnessContract,
  lifecycle: { accepting: () => boolean; beginOperation?: () => () => void },
): () => Promise<void> {
  const artifacts = new Map<string, Artifact>();
  const controllers = new Set<AbortController>();
  let closed = false;
  let preparing = 0;
  let retained = 0;
  // 【補足】期限切れ（またはクローズ後）の成果物を削除する。1 分ごとの定期実行（unref でプロセス終了を妨げない）と、
  // 各リクエストの開始時に呼ばれる。
  const expire = async () => {
    for (const [id, entry] of artifacts)
      if (entry.expiresAt <= Date.now() || closed) {
        artifacts.delete(id);
        retained -= entry.byteLength;
        await fs.rm(entry.directory, { recursive: true, force: true });
      }
  };
  const sweep = setInterval(() => {
    void expire().catch(() => undefined);
  }, 60_000);
  sweep.unref();
  app.use(
    HOSTED_PACKAGE_PREPARATION_PREFIX,
    hostedHarnessContractMiddleware(contract),
  );
  // 【補足】mode ごとのハンドラーを作る高階関数。処理の流れ:
  // 1. メタデータ検証 → 期限切れ掃除 → 排出中なら 409 → 容量超過なら 429
  // 2. 処理期限タイマーと、クライアント切断時の中断を設定し、一時ディレクトリに本文を受け取る
  //    （MCP レシピは 64KB まで、拡張アーカイブは MANAGED_PACKAGE_MAX_ARCHIVE_BYTES まで）
  // 3. inspect: アーカイブの検査結果を返す / preview: 準備した結果の検査情報だけ返す /
  //    prepare: 成果物を保持して preparationId を発行し 201 で返す（directory を undefined にして削除対象から外す）
  // 4. 失敗時は 400（中断なら aborted、互換性エラーなら理由付き）。finally で一時ディレクトリの削除とカウンタ戻しを必ず行う
  const handler =
    (mode: 'prepare' | 'preview' | 'inspect'): RequestHandler =>
    async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      let input: Envelope;
      try {
        input = envelope(req);
      } catch {
        res.status(400).json({ code: 'invalid_managed_package_input' });
        return;
      }
      await expire();
      if (closed || !lifecycle.accepting()) {
        res.status(409).json({ code: 'managed_package_preparation_draining' });
        return;
      }
      if (
        preparing >= MAX_PREPARING ||
        artifacts.size + preparing >= MAX_PREPARED ||
        retained + (preparing + 1) * INPUT_DISK_RESERVATION >
          MAX_TEMPORARY_BYTES
      ) {
        res.status(429).json({ code: 'managed_package_preparation_capacity' });
        return;
      }
      preparing++;
      const abort = new AbortController();
      controllers.add(abort);
      const timer = setTimeout(() => {
        abort.abort();
        req.destroy();
      }, DEADLINE_MS);
      timer.unref();
      res.once('close', () => {
        if (!res.writableEnded) abort.abort();
      });
      const finish = lifecycle.beginOperation?.();
      let directory: string | undefined;
      try {
        directory = await fs.mkdtemp(
          path.join(os.tmpdir(), 'qwen-hosted-package-'),
        );
        const file = path.join(directory, 'input');
        await receive(
          req,
          file,
          input.input.sourceKind === 'mcp'
            ? 64 * 1024
            : MANAGED_PACKAGE_MAX_ARCHIVE_BYTES,
          abort.signal,
        );
        if (mode === 'inspect') {
          if (input.input.sourceKind !== 'extension')
            throw new Error('Inspection requires an extension archive.');
          res.json(
            await inspectManagedPackageArchive(file, input.input, abort.signal),
          );
        } else {
          const prepared = await prepareManagedPackageImport(
            file,
            input.input,
            { destination: directory, signal: abort.signal },
          );
          await fs.rm(file, { force: true });
          abort.signal.throwIfAborted();
          if (mode === 'preview') {
            res.json(prepared.inspection);
            return;
          }
          if (retained + prepared.byteLength > MAX_RETAINED_BYTES) {
            res
              .status(429)
              .json({ code: 'managed_package_preparation_capacity' });
            return;
          }
          const preparationId = randomUUID();
          artifacts.set(preparationId, {
            directory,
            scope: scopeKey(input),
            expiresAt: Date.now() + TTL_MS,
            byteLength: prepared.byteLength,
          });
          retained += prepared.byteLength;
          directory = undefined;
          res.status(201).json({
            preparationId,
            packageDigest: prepared.packageDigest,
            manifest: prepared.manifest,
            inspection: prepared.inspection,
            standaloneSkill: prepared.standaloneSkill,
            byteLength: prepared.byteLength,
          });
        }
      } catch (error) {
        if (!res.headersSent && !res.destroyed)
          res.status(400).json({
            code: abort.signal.aborted
              ? 'managed_package_preparation_aborted'
              : 'managed_package_preparation_failed',
            ...(error instanceof ManagedPackageCompatibilityError
              ? { reasons: error.reasons }
              : error instanceof ManagedMcpRecipeError
                ? { reasons: ['Invalid Managed MCP recipe.'] }
                : {}),
          });
      } finally {
        clearTimeout(timer);
        controllers.delete(abort);
        try {
          if (directory)
            await fs.rm(directory, { recursive: true, force: true });
        } finally {
          preparing--;
          finish?.();
        }
      }
    };
  app.post(`${HOSTED_PACKAGE_PREPARATION_PREFIX}/prepare`, handler('prepare'));
  app.post(`${HOSTED_PACKAGE_PREPARATION_PREFIX}/inspect`, handler('inspect'));
  app.post(`${HOSTED_PACKAGE_PREPARATION_PREFIX}/preview`, handler('preview'));
  app.get(
    `${HOSTED_PACKAGE_PREPARATION_PREFIX}/:preparationId/archive`,
    // 【補足】準備済み成果物のダウンロード。スコープが一致しない、期限切れ、存在しない場合はすべて 404 にして、
    // 他のスコープの成果物の存在を推測させない。ファイルはストリームでレスポンスに流し込む（pipe）。
    async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      let key: string;
      try {
        if (
          typeof req.query['scope'] !== 'string' ||
          req.query['scope'].length > 2048
        )
          throw new Error('Invalid scope.');
        key = scopeKey(scope(JSON.parse(req.query['scope'])));
      } catch {
        res.status(400).json({ code: 'invalid_managed_package_scope' });
        return;
      }
      const entry = artifacts.get(String(req.params['preparationId']));
      if (
        !entry ||
        entry.scope !== key ||
        entry.expiresAt <= Date.now() ||
        closed
      ) {
        res.status(404).json({ code: 'managed_package_preparation_not_found' });
        return;
      }
      res
        .type('application/octet-stream')
        .setHeader('Content-Length', entry.byteLength);
      const stream = createReadStream(
        path.join(entry.directory, 'package.tar.gz'),
      );
      stream.on('error', () => res.destroy());
      res.once('close', () => stream.destroy());
      stream.pipe(res);
    },
  );
  // 【補足】クローズ関数: 新規受付を止め、定期掃除を止め、処理中のリクエストをすべて中断し、保持中の成果物を削除する。
  return async () => {
    closed = true;
    clearInterval(sweep);
    controllers.forEach((controller) => controller.abort());
    await expire();
  };
}
