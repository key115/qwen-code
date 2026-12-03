/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { Config } from '../../config/config.js';
import type { ArtifactHostConfig } from './publisher.js';
import { createArtifactPublisher } from './create-publisher.js';
import { LocalPublisher } from './local-publisher.js';
import { HostPublisher } from './host-publisher.js';
import { OssPublisher } from './oss-publisher.js';

// 【補足】このファイルの役割: create-publisher.ts の createArtifactPublisher()（設定値に応じて
// アーティファクトの公開先実装を選ぶファクトリ関数）のテスト。artifact-tool.ts の ArtifactTool
// コンストラクタから呼ばれ、設定 'local' / 'host' / 'oss' をそれぞれ LocalPublisher / HostPublisher /
// OssPublisher に対応付ける。ここでは「正しいクラスのインスタンスが返るか」だけを確認する。

// 【補足】公開先の種類と host 設定だけを返す偽 Config を作る。OSS 設定は固定値。
// `as unknown as Config` は必要なメソッドだけ持つオブジェクトを Config 型として扱うための二段キャスト。
const cfg = (
  kind: 'local' | 'host' | 'oss',
  host?: ArtifactHostConfig,
): Config =>
  ({
    getArtifactPublisherKind: () => kind,
    getArtifactHostConfig: () => host,
    getArtifactOssConfig: () => ({
      bucket: 'artifact-bucket',
      endpoint: 'oss-cn-hangzhou.aliyuncs.com',
    }),
  }) as unknown as Config;

describe('createArtifactPublisher', () => {
  it('returns LocalPublisher for the local kind', () => {
    expect(createArtifactPublisher(cfg('local'))).toBeInstanceOf(
      LocalPublisher,
    );
  });

  it('returns HostPublisher for the host kind', () => {
    const pub = createArtifactPublisher(
      cfg('host', {
        uploadCommand: 'up {file}',
        urlTemplate: 'https://h/{key}',
      }),
    );
    expect(pub).toBeInstanceOf(HostPublisher);
  });

  // 【補足】host 設定が無くても生成時には失敗させず、実際に公開する時点でエラーにする設計。
  // ツール登録（起動時）の段階で落ちると、アーティファクト機能を使わない人まで影響を受けるため【推測】。
  it('returns HostPublisher even when host config is missing (defers to publish-time error)', () => {
    expect(createArtifactPublisher(cfg('host'))).toBeInstanceOf(HostPublisher);
  });

  it('returns OssPublisher for the oss kind', () => {
    expect(createArtifactPublisher(cfg('oss'))).toBeInstanceOf(OssPublisher);
  });

  // 【補足】未知の種類（例: 's3'）は黙って既定値に倒さず例外にすること（設定ミスの早期発見）。
  it('rejects unknown publisher kinds', () => {
    const config = {
      getArtifactPublisherKind: () => 's3',
    } as unknown as Config;

    expect(() => createArtifactPublisher(config)).toThrow(
      /unknown artifact publisher kind/i,
    );
  });
});
