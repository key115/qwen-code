/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定（Config.getArtifactPublisherKind() 等）に応じて
// アーティファクトの公開バックエンド（ArtifactPublisher 実装）を 1 つ生成するファクトリ関数。
// 呼び出し元は artifact-tool.ts の ArtifactTool コンストラクタ（テスト用に publisher が注入されない場合）。
import type { Config } from '../../config/config.js';
import type { ArtifactPublisher } from './publisher.js';
import { LocalPublisher } from './local-publisher.js';
import { HostPublisher } from './host-publisher.js';
import { OssPublisher } from './oss-publisher.js';

/**
 * Selects the artifact publisher from config: `oss` (native Aliyun OSS),
 * `host` (upload via a user command), or `local` (file:// on disk, the
 * default). A misconfigured `host`/`oss` selection still
 * returns the publisher, which throws an actionable error at publish time
 * rather than silently falling back.
 *
 * 日本語
 * 設定からアーティファクトのパブリッシャーを選ぶ: `oss`（ネイティブ Aliyun OSS）、
 * `host`（ユーザーのコマンドでアップロード）、`local`（ディスク上の file://。既定）。
 * `host`/`oss` が誤設定でもパブリッシャーは返し、黙って別バックエンドへフォールバックするのではなく、
 * 公開時に対処方法の分かるエラーを投げる。
 *
 * 【補足】そのため設定が無い場合は空文字の設定（uploadCommand: '' 等）で生成している。
 * default 節の `const unknown: never = kind;` は網羅性チェック（exhaustiveness check）の定石。
 * ArtifactPublisherKind に新しい種別が追加されて case を書き忘れるとコンパイルエラーになる。
 */
export function createArtifactPublisher(config: Config): ArtifactPublisher {
  const kind = config.getArtifactPublisherKind();
  switch (kind) {
    case 'host':
      return new HostPublisher(
        config.getArtifactHostConfig() ?? {
          uploadCommand: '',
          urlTemplate: '',
        },
      );
    case 'oss':
      return new OssPublisher(
        config.getArtifactOssConfig() ?? { bucket: '', endpoint: '' },
      );
    case 'local':
      return new LocalPublisher();
    default: {
      const unknown: never = kind;
      throw new Error(`Unknown artifact publisher kind: ${unknown}`);
    }
  }
}
