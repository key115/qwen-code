/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { artifactIdFromPath } from './publisher.js';

// 【補足】このファイルの役割: publisher.ts の artifactIdFromPath()（ソースファイルのパスから
// アーティファクトの安定した ID を作る関数）のテスト。artifact-tool.ts が公開時に呼び、
// この ID が公開先のディレクトリ名や URL になる。そのため「同じファイルなら常に同じ ID」
// （再公開で同じ URL を上書き）、「違うファイルなら違う ID」であることが重要。
describe('artifactIdFromPath', () => {
  it('is stable for the same path', () => {
    const a = artifactIdFromPath('/tmp/project/report.html');
    const b = artifactIdFromPath('/tmp/project/report.html');
    expect(a).toBe(b);
  });

  // 【補足】"./" や "sub/.." を含む表記揺れのパスでも、正規化して同じ ID になること。
  it('normalizes equivalent paths to the same id', () => {
    const a = artifactIdFromPath('/tmp/project/report.html');
    const b = artifactIdFromPath('/tmp/project/./sub/../report.html');
    expect(a).toBe(b);
  });

  it('differs for different paths', () => {
    expect(artifactIdFromPath('/tmp/a.html')).not.toBe(
      artifactIdFromPath('/tmp/b.html'),
    );
  });

  // 【補足】相対パスはカレントディレクトリ（cwd）基準で絶対パスに解決してから ID 化されること。
  it('resolves relative paths against cwd deterministically', () => {
    const rel = artifactIdFromPath('report.html');
    const abs = artifactIdFromPath(path.resolve('report.html'));
    expect(rel).toBe(abs);
  });

  // 【補足】ID は 16 桁の 16 進文字列（ハッシュ値の先頭部分）。URL やファイル名にそのまま使える形であること。
  it('is a short hex string', () => {
    expect(artifactIdFromPath('/tmp/a.html')).toMatch(/^[0-9a-f]{16}$/);
  });
});
