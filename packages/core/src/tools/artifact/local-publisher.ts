/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: アーティファクトをローカルの ~/.qwen/artifacts/<id>/index.html に書き出し、
// file:// URL を返す既定の公開バックエンド（ArtifactPublisher 実装）。ネットワーク通信は一切しない。
// create-publisher.ts の createArtifactPublisher() から生成される。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Storage } from '../../config/storage.js';
import type {
  ArtifactPublisher,
  PublishArtifactInput,
  PublishedArtifact,
} from './publisher.js';

/**
 * Option B: writes the artifact to the local Qwen home and returns a file://
 * URL. No network, no sharing — the page opens directly in the browser. Keyed
 * by id under `~/.qwen/artifacts/{id}/index.html`, so redeploys overwrite in
 * place and keep the same URL.
 *
 * 日本語
 * 方式 B: アーティファクトをローカルの Qwen ホームに書き込み、file:// URL を返す。
 * ネットワークも共有もなく、ページはブラウザで直接開ける。`~/.qwen/artifacts/{id}/index.html` に
 * id 単位で置くので、再デプロイはその場で上書きされ、同じ URL が保たれる。
 */
export class LocalPublisher implements ArtifactPublisher {
  readonly kind = 'local';

  /** @param baseDir Override the output root (defaults to ~/.qwen/artifacts). （出力先ルートの上書き。既定は ~/.qwen/artifacts） */
  // 【補足】`private readonly baseDir` はパラメータプロパティ（parameter property）構文。
  // 引数宣言だけでフィールド定義と代入を兼ねる（Java のコンストラクタで this.baseDir = baseDir と書く手間を省く）。
  constructor(private readonly baseDir?: string) {}

  private getBaseDir(): string {
    return this.baseDir ?? path.join(Storage.getGlobalQwenDir(), 'artifacts');
  }

  // 【補足】ディレクトリを再帰的に作成（既存でもエラーにならない）してから index.html を上書きする。
  // signal を受け取らないのは、ローカル書き込みは短時間で終わり中断の必要がほぼ無いため【推測】。
  async publish(input: PublishArtifactInput): Promise<PublishedArtifact> {
    const dir = path.join(this.getBaseDir(), input.id);
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, 'index.html');
    await fs.writeFile(filePath, input.html, 'utf8');
    return {
      id: input.id,
      url: pathToFileURL(filePath).href,
      filePath,
    };
  }
}
