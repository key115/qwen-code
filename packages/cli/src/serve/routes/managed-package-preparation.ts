/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Application, Request, Response, RequestHandler } from 'express';
import {
  prepareManagedExtensionPackage,
  ManagedPackageCompatibilityError,
} from '@qwen-code/qwen-code-core/extension/managed-package.js';
import { parseInstallSource } from '@qwen-code/qwen-code-core/extension/marketplace.js';
import type { ExtensionsController } from './workspace-extensions-controller.js';

// 【補足】このファイルの役割: 拡張機能を「元のインストール元（git / アーカイブ / ローカル絶対パス等）」から
// 取得し、指定プラットフォーム向けの Managed パッケージ（package.tar.gz）として準備する 2 つのルートを登録する。
//   POST {base}/managed-packages/prepare                 : パッケージを作り一時ディレクトリに置く（201）
//   GET  {base}/managed-packages/:preparationId/archive  : 作ったアーカイブをダウンロードする
// base は '/workspace/extensions' など。登録元は packages/cli/src/serve/routes/workspace-extensions.ts の
// registerFor()。クライアント側は packages/sdk-typescript/src/daemon/DaemonClient.ts の
// prepareManagedPackage()。パッケージ生成本体は core の prepareManagedExtensionPackage()。
// 準備済みパッケージはメモリ上の Map で管理し、15 分で期限切れ、1 分ごとの掃除で削除する。

// 【補足】引数:
// - resolve: リクエストから対象ワークスペースの拡張コントローラーを解決する関数。trust=true なら
//   未信頼ワークスペースを拒否する。解決できなければ自分でエラーレスポンスを返して null を返す。
// - mutate: 書き込み系ルート用の認可ミドルウェアのファクトリ（strict で信頼された要求に限定）。
export function registerManagedPackagePreparation(
  app: Application,
  base: string,
  resolve: (
    req: Request,
    res: Response,
    trust: boolean,
  ) => ExtensionsController | null,
  mutate: (options: { strict: boolean }) => RequestHandler,
): void {
  // 【補足】preparing: 生成中の件数、prepared: 生成済み（id → 一時ディレクトリ・期限・所有コントローラー）。
  // 両者の合計が 16 に達すると 429 で新規受付を断る（ディスクと CPU の使い過ぎ防止）。
  // sweep は 60 秒ごとに期限切れエントリを削除する定期タイマー。unref() すると、このタイマーだけが
  // 残っている場合に Node.js プロセスの終了を妨げない。
  let preparing = 0;
  const prepared = new Map<
    string,
    { directory: string; expiresAt: number; owner: ExtensionsController }
  >();
  const sweep = setInterval(() => {
    for (const [id, entry] of prepared) {
      if (entry.expiresAt <= Date.now()) {
        prepared.delete(id);
        void fs.rm(entry.directory, { recursive: true, force: true });
      }
    }
  }, 60_000);
  sweep.unref();

  app.post(
    `${base}/managed-packages/prepare`,
    mutate({ strict: true }),
    async (req, res) => {
      const controller = resolve(req, res, true);
      if (
        !controller ||
        !controller.validateExtensionMutationClient(req, res, {
          requireClientId: false,
        })
      )
        return;
      // 【補足】入力検証。必須: source（4096 文字以内）、consent === true（ユーザーの明示的同意）、
      // target.platform（linux | darwin）、target.arch（arm64 | x64 | any）。任意: ref（git の参照、
      // 256 文字以内）。ref が '-' で始まるのを禁じるのは、git コマンドにオプションとして解釈される
      // 引数注入（argument injection）を防ぐため。
      const body: unknown = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body))
        return res.status(400).json({ code: 'invalid_managed_package_source' });
      const input = body as Record<string, unknown>;
      const target = input['target'] as
        | { platform?: string; arch?: string }
        | undefined;
      if (
        typeof input['source'] !== 'string' ||
        input['source'].length > 4096 ||
        input['consent'] !== true ||
        !target ||
        !['linux', 'darwin'].includes(target.platform ?? '') ||
        !['arm64', 'x64', 'any'].includes(target.arch ?? '') ||
        (input['ref'] !== undefined &&
          (typeof input['ref'] !== 'string' ||
            input['ref'].startsWith('-') ||
            input['ref'].length > 256))
      ) {
        return res.status(400).json({ code: 'invalid_managed_package_source' });
      }
      if (prepared.size + preparing >= 16)
        return res
          .status(429)
          .json({ code: 'managed_package_preparation_capacity' });
      // 【補足】中断制御（AbortController）。10 分のタイムアウト、またはクライアントが応答完了前に
      // 接続を切った（'close' かつ未完了）場合に abort し、git clone やダウンロードを打ち切らせる。
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 10 * 60_000);
      timer.unref();
      res.once('close', () => {
        if (!res.writableEnded) abort.abort();
      });
      let directory: string | undefined;
      preparing++;
      try {
        // 【補足】インストール元を解析する。相対パスのローカル指定、マーケットプレイス経由
        // （pluginName / marketplaceConfig を伴う）指定は「元のソース」ではないので 400 で拒否する。
        const source = await parseInstallSource(input['source']);
        if (
          (source.type === 'local' && !path.isAbsolute(source.source)) ||
          source.pluginName ||
          source.marketplaceConfig
        ) {
          return res
            .status(400)
            .json({ code: 'managed_package_original_source_required' });
        }
        source.ref = input['ref'] as string | undefined;
        directory = await fs.mkdtemp(
          path.join(os.tmpdir(), 'qwen-managed-publish-'),
        );
        const result = await prepareManagedExtensionPackage(source, {
          target: target as {
            platform: 'linux' | 'darwin';
            arch: 'arm64' | 'x64' | 'any';
          },
          destination: directory,
          signal: abort.signal,
        });
        // 【補足】生成には時間がかかるので、その間にワークスペースのランタイムが差し替わっていないか
        // 再解決して確認する。変わっていたら 409（別のランタイムに結果を紐づけない）。
        if (resolve(req, res, true) !== controller) {
          if (!res.headersSent)
            res.status(409).json({ code: 'managed_package_target_changed' });
          return;
        }
        const id = randomUUID();
        prepared.set(id, {
          directory,
          expiresAt: Date.now() + 15 * 60_000,
          owner: controller,
        });
        // 【補足】所有権を Map に移したので directory を undefined にし、finally での削除を避ける。
        // archiveUrl はリクエスト URL（クエリ除去）から '/managed-packages/prepare' を取り除いて
        // ダウンロード用パスを組み立てたもの。
        directory = undefined;
        return res.status(201).json({
          packageDigest: result.packageDigest,
          manifest: result.manifest,
          sourceRevision: result.sourceRevision,
          archiveUrl: `${req.originalUrl.split('?')[0].replace(/\/managed-packages\/prepare$/, '')}/managed-packages/${id}/archive`,
        });
      } catch (error) {
        // 【補足】互換性エラー（ManagedPackageCompatibilityError）だけはメッセージを返し、
        // それ以外は内部情報を漏らさない汎用メッセージにする。finally で生成中カウンタを戻し、
        // 失敗時に残った一時ディレクトリを削除する。
        if (!res.headersSent)
          res.status(400).json({
            code: 'managed_package_preparation_failed',
            error:
              error instanceof ManagedPackageCompatibilityError
                ? error.message
                : 'The original package could not be prepared for the selected target.',
          });
      } finally {
        clearTimeout(timer);
        preparing--;
        if (directory) await fs.rm(directory, { recursive: true, force: true });
      }
      return;
    },
  );

  app.get(
    `${base}/managed-packages/:preparationId/archive`,
    async (req, res) => {
      // 【補足】ダウンロード。未知・期限切れ・別ワークスペース（所有コントローラー不一致）の id は
      // すべて同じ 404 にして存在を推測させない。ファイルはストリーム（createReadStream → pipe）で
      // 送り、メモリに全体を読み込まない。読み取りエラーなら接続を破棄し、クライアント切断時は
      // ストリームを閉じてファイルハンドルを解放する。
      const owner = resolve(req, res, true);
      if (!owner) return;
      const entry = prepared.get(String(req.params['preparationId']));
      if (!entry || entry.expiresAt <= Date.now() || entry.owner !== owner)
        return res
          .status(404)
          .json({ code: 'managed_package_preparation_not_found' });
      const archive = path.join(entry.directory, 'package.tar.gz');
      const stat = await fs.stat(archive).catch(() => undefined);
      if (!stat)
        return res
          .status(404)
          .json({ code: 'managed_package_preparation_not_found' });
      res.setHeader('Cache-Control', 'no-store');
      res
        .type('application/octet-stream')
        .setHeader('Content-Length', stat.size);
      const stream = createReadStream(archive, { flags: 'r' });
      stream.on('error', () => res.destroy());
      res.once('close', () => stream.destroy());
      stream.pipe(res);
      return;
    },
  );
}
