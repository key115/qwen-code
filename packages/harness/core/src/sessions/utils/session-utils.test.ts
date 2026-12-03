/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-utils.ts の小さなユーティリティ関数群のテスト。
//   - isSafeSessionFileStem: セッションファイル名（拡張子を除いた部分）がパストラバーサル等の危険を含まないか
//   - isUuidSessionId: 文字列が UUID 形式のセッション ID か
//   - isNumericSessionIndex: 文字列が一覧の番号（1 以上の整数）か
//   - sanitizePath: プロジェクトのパスをバケットディレクトリ名に変換する
//   - resolveBucketDir: プロジェクトに対応するバケットディレクトリ（<設定ルート>/projects/<変換名>）を求める
// StandardSessionManager や FileSystemSessionReader が ID の検証・保存先決定に使う。
import { describe, expect, it } from 'vitest';
import {
  isNumericSessionIndex,
  isSafeSessionFileStem,
  isUuidSessionId,
  resolveBucketDir,
  sanitizePath,
} from './session-utils.js';
import {
  setConfigHomeDir,
  resetConfigHomeDirCache,
} from '../config/sessions-config.js';

// 【補足】ファイル名として安全な文字（英数字・ハイフン・ドット等）だけなら true、
// 「..」やスラッシュ・空白を含むものは false。ユーザー入力の ID をそのままファイルパスに使うため必須の検査。
describe('isSafeSessionFileStem', () => {
  it('accepts safe file stems', () => {
    expect(isSafeSessionFileStem('abc-123')).toBe(true);
    expect(isSafeSessionFileStem('session.v1')).toBe(true);
  });

  it('rejects path traversal and unsafe characters', () => {
    expect(isSafeSessionFileStem('..')).toBe(false);
    expect(isSafeSessionFileStem('/etc/passwd')).toBe(false);
    expect(isSafeSessionFileStem('a b')).toBe(false);
  });
});

// 【補足】正規形の UUID（8-4-4-4-12 桁の 16 進数）だけを UUID と判定する。
describe('isUuidSessionId', () => {
  it('accepts canonical UUIDs', () => {
    expect(isUuidSessionId('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
  });

  it('rejects non-UUID strings', () => {
    expect(isUuidSessionId('abc-123')).toBe(false);
    expect(isUuidSessionId('')).toBe(false);
  });
});

// 【補足】/resume 3 のような番号指定を判定する。0・負数・小数・数字以外は番号とみなさない。
describe('isNumericSessionIndex', () => {
  it('accepts positive base-10 integers', () => {
    expect(isNumericSessionIndex('3')).toBe(true);
    expect(isNumericSessionIndex('42')).toBe(true);
  });

  it('rejects zero, negatives, and non-numeric values', () => {
    expect(isNumericSessionIndex('0')).toBe(false);
    expect(isNumericSessionIndex('-1')).toBe(false);
    expect(isNumericSessionIndex('abc')).toBe(false);
    expect(isNumericSessionIndex('1.5')).toBe(false);
  });
});

// 【補足】sanitizePath はパス中の英数字以外の文字をハイフンに置き換え、1 つのディレクトリ名にする。
describe('sanitizePath', () => {
  it('replaces non-alphanumeric characters with dashes', () => {
    expect(sanitizePath('/Users/me/project')).toBe('-Users-me-project');
  });

  // 【補足】大文字小文字は保持する（Core 側の同名処理と同じ結果にして、同じバケットを指すため）。
  it('preserves case to match core behavior', () => {
    expect(sanitizePath('/My/Projects/App')).toBe('-My-Projects-App');
  });

  it('does not trim leading or trailing dashes', () => {
    expect(sanitizePath('--foo--')).toBe('--foo--');
  });

  // 【補足】Windows のパス（C:\...）でもコロンやバックスラッシュがハイフンになる。
  it('handles Windows-style paths', () => {
    expect(sanitizePath('C:\\Users\\me\\project')).toBe('C--Users-me-project');
  });

  // 【補足】長すぎるパスは 200 文字程度で切り詰め、末尾にハッシュ（djb2 アルゴリズム）を付けて
  // ファイル名の長さ制限を超えないようにする。
  it('truncates long paths and appends a djb2 hash', () => {
    const longPath = '/Users/me/' + 'very-long-project-name/'.repeat(20);
    const sanitized = sanitizePath(longPath);
    expect(sanitized.length).toBeLessThanOrEqual(200 + 1 + 10);
    expect(sanitized).toMatch(/^-Users-me-very-long-project-name.*-[a-z0-9]+$/);
  });

  // 【補足】先頭が同じで切り詰め後に同じになる長いパスでも、ハッシュにより別の名前になる（衝突防止）。
  it('produces different hashes for different long paths with the same prefix', () => {
    const prefix = '/a/'.repeat(80);
    const a = sanitizePath(prefix + 'suffix-one');
    const b = sanitizePath(prefix + 'suffix-two');
    expect(a).not.toBe(b);
  });
});

describe('resolveBucketDir', () => {
  // 【補足】呼び出し側がバケットディレクトリを指定した場合は、その値をそのまま使う（テストで多用）。
  it('uses the caller-provided bucket override when given', () => {
    expect(resolveBucketDir('/any', '/override/dir')).toBe('/override/dir');
  });

  // 【補足】指定が無い場合は、設定ルート配下の sanitizePath した名前のディレクトリを使う。
  it('falls back to the sanitized default bucket', () => {
    const dir = resolveBucketDir('/Users/me/project');
    expect(dir).toContain('-Users-me-project');
  });

  // 【補足】setConfigHomeDir で設定ルートを変えると、バケットもその下（/custom/config/projects/...）になる。
  // try/finally で必ず設定を元に戻し、他のテストへの影響を防いでいる。
  it('honors the configured config home root', () => {
    setConfigHomeDir('/custom/config');
    try {
      expect(resolveBucketDir('/Users/me/project')).toBe(
        '/custom/config/projects/-Users-me-project',
      );
    } finally {
      setConfigHomeDir(undefined);
      resetConfigHomeDirCache();
    }
  });
});
