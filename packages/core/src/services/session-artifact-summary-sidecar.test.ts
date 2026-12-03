/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-artifact-summary-sidecar.ts の単体テスト。
// このサイドカー `<sessionId>.artifacts.json` はセッション一覧で「復元可能なアーティファクト数」を
// ジャーナルを読まずに表示するための派生キャッシュ。テストでは次を確認する:
//   1. ファイル名・保存場所（トランスクリプトの隣）
//   2. 件数の round-trip と、不正値（負数・小数・文字列・上限超え・欠落）の拒否
//   3. 上限 MAX_PERSISTED_ARTIFACTS ちょうどは許可される境界条件
//   4. 削除・移動（アーカイブ）がベストエフォートであること
//   5. 非同期リーダーの ENOENT/破損/その他エラー/AbortSignal の扱い
// 実ファイルシステムの一時ディレクトリを使い、モックは使わない。
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_PERSISTED_ARTIFACTS } from './session-artifact-persistence.js';
import {
  moveSessionArtifactSummarySidecar,
  readSessionArtifactSummarySidecar,
  readSessionArtifactSummarySidecarAsync,
  removeSessionArtifactSummarySidecar,
  sessionArtifactSummarySidecarPath,
  writeSessionArtifactSummarySidecar,
} from './session-artifact-summary-sidecar.js';

// 【補足】同期 API（書き込み・同期読込・削除・移動）の検証グループ。
describe('session artifact summary sidecar', () => {
  let directory: string;
  let filePath: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-summary-'));
    filePath = sessionArtifactSummarySidecarPath(directory, 'session-1');
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  // 【補足】パス規約 `<sessionId>.artifacts.json` を固定する。一覧生成側（cli の session-list.ts）が
  // この名前でファイルを探すため、変わると件数表示が黙って消える。
  it('names the sidecar next to the transcript', () => {
    expect(filePath).toBe(path.join(directory, 'session-1.artifacts.json'));
  });

  // 【補足】件数に加えて version と更新時刻 updatedAt（ISO 文字列）が書かれることも確認する。
  // `sidecar?.version` の `?.` はオプショナルチェーン（undefined なら undefined を返し例外にしない）。
  it('round-trips a count', () => {
    expect(writeSessionArtifactSummarySidecar(filePath, 3)).toBe(true);
    const sidecar = readSessionArtifactSummarySidecar(filePath);
    expect(sidecar?.version).toBe(1);
    expect(sidecar?.artifactCount).toBe(3);
    expect(typeof sidecar?.updatedAt).toBe('string');
    expect(sidecar?.updatedAt.length).toBeGreaterThan(0);
  });

  // 【補足】0 は falsy だが有効な件数。`if (!count)` のような誤った判定で欠落扱いにならないことの確認。
  it('round-trips a zero count', () => {
    expect(writeSessionArtifactSummarySidecar(filePath, 0)).toBe(true);
    expect(readSessionArtifactSummarySidecar(filePath)?.artifactCount).toBe(0);
  });

  it('returns undefined for a missing sidecar', () => {
    expect(readSessionArtifactSummarySidecar(filePath)).toBeUndefined();
  });

  // 【補足】it.each は表形式（パラメタライズド）テスト（JUnit の @ParameterizedTest に相当）。
  // 各行 [ラベル, 書き込む JSON] について、読込側の検証で undefined になることを確認する。
  // 501 は上限 MAX_PERSISTED_ARTIFACTS（500）を 1 超えた値。
  it.each([
    ['wrong version', { version: 2, artifactCount: 3, updatedAt: 'x' }],
    ['negative count', { version: 1, artifactCount: -1, updatedAt: 'x' }],
    ['fractional count', { version: 1, artifactCount: 1.5, updatedAt: 'x' }],
    ['string count', { version: 1, artifactCount: '3', updatedAt: 'x' }],
    ['count above cap', { version: 1, artifactCount: 501, updatedAt: 'x' }],
    ['missing count', { version: 1, updatedAt: 'x' }],
  ])('rejects %s', (_label, body) => {
    fs.writeFileSync(filePath, JSON.stringify(body));
    expect(readSessionArtifactSummarySidecar(filePath)).toBeUndefined();
  });

  it('rejects malformed JSON', () => {
    fs.writeFileSync(filePath, '{not json');
    expect(readSessionArtifactSummarySidecar(filePath)).toBeUndefined();
  });

  it('accepts the cap boundary count (read and write)', () => {
    // The rejection table pins 501; the acceptance side pins that the
    // boundary is > MAX, not >= MAX (a legal snapshot truncates to exactly
    // MAX_PERSISTED_ARTIFACTS, so this count is reachable).
    //
    // 日本語
    // 上の it.each の拒否テーブルは 501 を固定している。こちらの受理側は、境界が「>= MAX」ではなく
    // 「> MAX」であることを固定する（正当なスナップショットはちょうど MAX_PERSISTED_ARTIFACTS 件に
    // 切り詰められるため、この件数は実際に到達しうる）。
    expect(
      writeSessionArtifactSummarySidecar(filePath, MAX_PERSISTED_ARTIFACTS),
    ).toBe(true);
    expect(readSessionArtifactSummarySidecar(filePath)?.artifactCount).toBe(
      MAX_PERSISTED_ARTIFACTS,
    );
  });

  // 【補足】書き込み側も不正な件数（NaN を含む）を拒否し、ファイルを作らないことを確認する。
  // `%p` はテスト名に値を整形して埋め込むプレースホルダー。
  it.each([-1, 1.5, Number.NaN, 501])(
    'refuses to write invalid count %p',
    (bad) => {
      expect(writeSessionArtifactSummarySidecar(filePath, bad)).toBe(false);
      expect(fs.existsSync(filePath)).toBe(false);
    },
  );

  // 【補足】削除後に再度削除しても例外を投げない（セッション削除処理を止めない）ことの確認。
  it('removes the sidecar and tolerates a missing file', () => {
    writeSessionArtifactSummarySidecar(filePath, 2);
    removeSessionArtifactSummarySidecar(filePath);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(() => removeSessionArtifactSummarySidecar(filePath)).not.toThrow();
  });

  // 【補足】セッションのアーカイブ時に、サイドカーも archive/ 側へ移動され内容が保たれることの確認。
  it('moves the sidecar across archive states', () => {
    writeSessionArtifactSummarySidecar(filePath, 4);
    fs.mkdirSync(path.join(directory, 'archive'));
    const destination = path.join(
      directory,
      'archive',
      'session-1.artifacts.json',
    );
    moveSessionArtifactSummarySidecar(filePath, destination);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(readSessionArtifactSummarySidecar(destination)?.artifactCount).toBe(
      4,
    );
  });

  // 【補足】移動元が無い（サイドカー未作成の古いセッション等）場合も例外にならず、移動先も作られないこと。
  it('treats a missing source as a no-op move', () => {
    const destination = path.join(
      directory,
      'archive',
      'session-1.artifacts.json',
    );
    expect(() =>
      moveSessionArtifactSummarySidecar(filePath, destination),
    ).not.toThrow();
    expect(fs.existsSync(destination)).toBe(false);
  });
});

// 【補足】非同期リーダー readSessionArtifactSummarySidecarAsync() の検証グループ。
// セッション一覧生成で多数のセッションを並行に読むため非同期版が用意されている。
// 同期版との違いは「ENOENT 以外のエラーは握りつぶさず再送出する」点と AbortSignal 対応。
describe('session artifact summary sidecar — async reader', () => {
  let directory: string;
  let filePath: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-summary-'));
    filePath = sessionArtifactSummarySidecarPath(directory, 'session-1');
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  // 【補足】正常系では同期版と同じ結果を返すことを確認（2 つの実装の挙動ずれ防止）。
  it('reads a valid sidecar like the sync reader', async () => {
    writeSessionArtifactSummarySidecar(filePath, 3);
    await expect(
      readSessionArtifactSummarySidecarAsync(filePath),
    ).resolves.toEqual(readSessionArtifactSummarySidecar(filePath));
  });

  it('returns undefined for a missing sidecar (ENOENT)', async () => {
    await expect(
      readSessionArtifactSummarySidecarAsync(filePath),
    ).resolves.toBeUndefined();
  });

  it('returns undefined for corrupt JSON', async () => {
    fs.writeFileSync(filePath, '{not json');
    await expect(
      readSessionArtifactSummarySidecarAsync(filePath),
    ).resolves.toBeUndefined();
  });

  // 【補足】ファイルの代わりにディレクトリを置き、読込で EISDIR エラーを起こす。
  // 「ファイルが無い」以外の異常は隠さず呼び出し元へ伝える仕様であることを確認する。
  it('rethrows non-ENOENT read errors (directory at the path)', async () => {
    fs.mkdirSync(filePath);
    await expect(
      readSessionArtifactSummarySidecarAsync(filePath),
    ).rejects.toMatchObject({ code: 'EISDIR' });
  });

  // 【補足】既に abort 済みの AbortController（中断シグナル）を渡すと、読込を始めずに
  // AbortError で reject されることの確認。一覧取得がキャンセルされたときに無駄な I/O をしないため。
  it('rejects with AbortError when the signal is already aborted', async () => {
    writeSessionArtifactSummarySidecar(filePath, 3);
    const controller = new AbortController();
    controller.abort();
    await expect(
      readSessionArtifactSummarySidecarAsync(filePath, {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
