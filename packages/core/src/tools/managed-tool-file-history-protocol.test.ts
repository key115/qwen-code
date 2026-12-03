/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-tool-file-history-protocol.ts の単体テスト。
// Managed Runtime（ツール実行を別プロセスのワーカーに委ねる仕組み）では、ファイル履歴（スナップショット）と
// ツール実行コンテキスト（ワークスペース・ignore 設定・出力上限など）をプロセス間で JSON として受け渡す。
// 受信側はその値を信用できないので、parse 系関数で許可されたキー・型・形式（UUID、ISO 時刻、正規化済み絶対パス、
// ".." を含まない相対パス等）を厳格に検証してからファイルシステム操作に使う。
// 本テストは「正しい値は防御的コピーとして通し、不正・拡張・過大な値はファイルシステムに触れる前に拒否する」ことを検証する。
// 主な利用元: packages/cli/src/serve/managed-runtime-provider-protocol.ts、managed-runtime-provider-worker.ts。
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  captureManagedToolExecutionContext,
  parseManagedToolFileHistoryBinding,
  type ManagedToolExecutionContext,
  parseManagedToolFileHistoryPromptId,
  parseManagedToolFileHistoryState,
} from './managed-tool-file-history-protocol.js';
import { managedToolDigest } from './managed-tool-protocol.js';
import type { Config } from '../config/config.js';

// 【補足】共通のテストデータ: 履歴の持ち主セッション ID とランタイム側セッション ID（UUID）、
// 1 件のバックアップ記録（backup）、それを含むスナップショット（snapshot）、ワーカーに渡す binding 全体。
// path.resolve で OS に合った絶対パスを作るので、Windows でも同じテストが通る。
const ownerSessionId = '550e8400-e29b-41d4-a716-446655440108';
const ownerRuntimeSessionId = '550e8400-e29b-41d4-a716-446655440109';
const timestamp = '2026-09-09T00:00:00.000Z';
const backup = {
  backupFileName: '0123456789abcdef@v1',
  version: 1,
  backupTime: timestamp,
};
const snapshot = {
  promptId: 'parent-turn',
  timestamp,
  trackedFileBackups: { 'proof.txt': backup },
};
const binding = {
  ownerSessionId,
  ownerRuntimeSessionId,
  executionCwd: path.resolve('managed-child'),
  snapshots: [snapshot],
};

describe('managed file history protocol', () => {
  // 【補足】ワーカーで呼び出し元と同じ条件を再現するための実行コンテキストの正しい例。
  const context: ManagedToolExecutionContext = {
    workspaceDirectories: [
      binding.executionCwd,
      path.resolve('additional-workspace'),
    ],
    memoryBaseDir: path.resolve('gateway-memory'),
    lsToolEnabled: true,
    fileFilteringOptions: {
      respectGitIgnore: false,
      respectQwenIgnore: true,
      customIgnoreFiles: [],
    },
  };

  // 【補足】実行スコープ（ワークスペースディレクトリ、ignore 設定）は受け取ったものをそのままコピーし、
  // ディレクトリや既定の ignore ファイルを勝手に追加しない。入力を後から書き換えても結果は変わらない（防御的コピー）。
  // ワークスペースディレクトリが空の配列でも受け付ける。
  it('copies the exact execution scope without adding directories or default ignore files', () => {
    const input = { ...binding, executionContext: structuredClone(context) };
    const parsed = parseManagedToolFileHistoryBinding(input);
    expect(parsed).toEqual(input);
    input.executionContext.workspaceDirectories.reverse();
    input.executionContext.fileFilteringOptions.customIgnoreFiles.push(
      '.laterignore',
    );
    expect(parsed.executionContext).toEqual(context);
    expect(
      parseManagedToolFileHistoryBinding({
        ...binding,
        executionContext: { ...context, workspaceDirectories: [] },
      }).executionContext?.workspaceDirectories,
    ).toEqual([]);
  });

  // 【補足】captureManagedToolExecutionContext（Config から実行コンテキストを写し取る）→ JSON 化 → parse の往復で値が保たれることを確認する。
  // 無制限（Infinity）は JSON で表せないので null に変換される。文字数上限は null（無制限）と 17.5 の両方で確認する。
  // grep の ripgrep 利用設定と「文字数上限が明示設定か（charsExplicit）」も保たれ、往復後の値は元の値と独立したコピーになる。
  it.each([null, 17.5])(
    'round trips explicit output limits (%s) and backend preferences',
    (chars) => {
      const config = {
        getWorkspaceContext: () => ({
          getDirectories: () => context.workspaceDirectories,
        }),
        isLsToolEnabled: () => context.lsToolEnabled,
        getFileFilteringOptions: () => context.fileFilteringOptions,
        getUseRipgrep: () => false,
        getUseBuiltinRipgrep: () => true,
        getTruncateToolOutputThreshold: () => chars ?? Infinity,
        getTruncateToolOutputLines: () => Infinity,
        isTruncateToolOutputThresholdExplicit: () => true,
      } as unknown as Config;
      const captured = captureManagedToolExecutionContext(config);
      expect(captured.grepOptions).toEqual({
        useRipgrep: false,
        useBuiltinRipgrep: true,
      });
      expect(captured.outputLimits).toEqual({
        chars,
        lines: null,
        charsExplicit: true,
      });
      const parsed = parseManagedToolFileHistoryBinding(
        JSON.parse(JSON.stringify({ ...binding, executionContext: captured })),
      );
      expect(parsed.executionContext).toEqual(captured);
      captured.grepOptions!.useRipgrep = true;
      captured.outputLimits!.lines = 3;
      expect(parsed.executionContext?.grepOptions?.useRipgrep).toBe(false);
      expect(parsed.executionContext?.outputLimits?.lines).toBeNull();
    },
  );

  // 【補足】grep 設定の欠落・型違い・余計なキー、出力上限の 0 や負数・Infinity・NaN（JSON で null 以外の不正値）、
  // charsExplicit の欠落や型違いを拒否する。
  it.each([
    { grepOptions: {} },
    { grepOptions: { useRipgrep: 'true', useBuiltinRipgrep: true } },
    { grepOptions: { useRipgrep: true, useBuiltinRipgrep: true, extra: true } },
    { outputLimits: { chars: 0, lines: 1, charsExplicit: false } },
    { outputLimits: { chars: 1, lines: -1, charsExplicit: false } },
    { outputLimits: { chars: Infinity, lines: 1, charsExplicit: false } },
    { outputLimits: { chars: NaN, lines: 1, charsExplicit: false } },
    { outputLimits: { chars: null, lines: null } },
    { outputLimits: { chars: null, lines: null, charsExplicit: 'false' } },
  ])('rejects invalid search preferences and limits', (extra) => {
    expect(() =>
      parseManagedToolFileHistoryBinding({
        ...binding,
        executionContext: { ...context, ...extra },
      }),
    ).toThrow();
  });

  // 【補足】実行コンテキストとして不正なもの: 余計なキー、相対パスや重複したワークスペースディレクトリ、相対パスの memoryBaseDir、
  // 型違い、親ディレクトリを指す ignore ファイル名（'../parent'）、既定と重なる '.qwenignore'、重複した ignore ファイル名。
  it.each([
    { ...context, extra: true },
    { ...context, workspaceDirectories: ['relative'] },
    {
      ...context,
      workspaceDirectories: [binding.executionCwd, binding.executionCwd],
    },
    { ...context, memoryBaseDir: 'relative' },
    { ...context, lsToolEnabled: 'true' },
    {
      ...context,
      fileFilteringOptions: { ...context.fileFilteringOptions, extra: true },
    },
    {
      ...context,
      fileFilteringOptions: {
        ...context.fileFilteringOptions,
        respectGitIgnore: 'true',
      },
    },
    {
      ...context,
      fileFilteringOptions: {
        ...context.fileFilteringOptions,
        customIgnoreFiles: ['../parent'],
      },
    },
    {
      ...context,
      fileFilteringOptions: {
        ...context.fileFilteringOptions,
        customIgnoreFiles: ['.qwenignore'],
      },
    },
    {
      ...context,
      fileFilteringOptions: {
        ...context.fileFilteringOptions,
        customIgnoreFiles: ['.custom', '.custom'],
      },
    },
  ])('rejects malformed execution context', (executionContext) => {
    expect(() =>
      parseManagedToolFileHistoryBinding({ ...binding, executionContext }),
    ).toThrow();
  });

  // 【補足】ファイル履歴は長いセッションで蓄積して 1 MiB を超え得るので、履歴用の大きな上限（8 MiB）で受け付ける。
  // 一方、通常のツール入力の上限（1 MiB を指定した managedToolDigest）は広げていないことも確認する。
  it('accepts accumulated history above 1 MiB without widening tool input limits', () => {
    const trackedFileBackups = Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => [
        `${'directory/'.repeat(5)}file-${i}.txt`,
        backup,
      ]),
    );
    const snapshots = Array.from({ length: 100 }, (_, i) => ({
      promptId: `turn-${i}`,
      timestamp,
      trackedFileBackups,
    }));
    const state = { ownerSessionId, revision: 100, snapshots };
    expect(Buffer.byteLength(JSON.stringify(state))).toBeGreaterThan(
      1024 * 1024,
    );
    expect(
      parseManagedToolFileHistoryBinding({ ...binding, snapshots }).snapshots,
    ).toEqual(snapshots);
    expect(parseManagedToolFileHistoryState(state)).toEqual(state);
    expect(() => managedToolDigest(state, 1024 * 1024)).toThrow('size limit');
  });

  // 【補足】正しい binding はコピーとして返し（元の配列・オブジェクトとは別物）、空のスナップショットや
  // バックアップに失敗した記録（backupFileName: null, failed: true、作業ディレクトリ外の絶対パスのキー）も保持する。
  it('copies valid bindings and preserves empty snapshots and explicit failed backups', () => {
    const input = {
      ...binding,
      snapshots: [
        snapshot,
        { promptId: 'next', timestamp, trackedFileBackups: {} },
        {
          promptId: 'failed',
          timestamp,
          trackedFileBackups: {
            [path.resolve('outside.txt')]: {
              ...backup,
              backupFileName: null,
              failed: true,
            },
          },
        },
      ],
    };
    const parsed = parseManagedToolFileHistoryBinding(input);
    expect(parsed).toEqual(input);
    expect(parsed.snapshots).not.toBe(input.snapshots);
    expect(parsed.snapshots[0].trackedFileBackups['proof.txt']).not.toBe(
      backup,
    );
    expect(() => managedToolDigest(parsed)).not.toThrow();
    expect(
      parseManagedToolFileHistoryState({
        ownerSessionId,
        revision: 0,
        snapshots: [],
      }),
    ).toEqual({ ownerSessionId, revision: 0, snapshots: [] });
  });

  // 【補足】ファイルシステムを使う前に拒否すべき binding: 余計なキー、大文字の UUID（正規形でない）、
  // パス区切りを含むランタイムセッション ID、相対パスや '..' を含む executionCwd、スナップショットの欠落や重複した promptId、
  // 不正な時刻、配列の trackedFileBackups、作業ディレクトリ外を指す相対キー（'../outside'、Windows 形式の '..\\outside'）。
  // パストラバーサル（`..` で意図しない場所を読み書きさせる攻撃）を防ぐための検証。
  it.each([
    { ...binding, extra: true },
    { ...binding, ownerSessionId: ownerSessionId.toUpperCase() },
    { ...binding, ownerRuntimeSessionId: '../another-owner' },
    { ...binding, executionCwd: 'relative' },
    { ...binding, executionCwd: `${binding.executionCwd}${path.sep}..` },
    { ...binding, snapshots: undefined },
    { ...binding, snapshots: [snapshot, snapshot] },
    { ...binding, snapshots: [{ ...snapshot, extra: true }] },
    { ...binding, snapshots: [{ ...snapshot, timestamp: 'invalid' }] },
    { ...binding, snapshots: [{ ...snapshot, trackedFileBackups: [] }] },
    {
      ...binding,
      snapshots: [
        { ...snapshot, trackedFileBackups: { '../outside': backup } },
      ],
    },
    {
      ...binding,
      snapshots: [
        { ...snapshot, trackedFileBackups: { '..\\outside': backup } },
      ],
    },
  ])('rejects malformed bindings before filesystem use', (input) => {
    expect(() => parseManagedToolFileHistoryBinding(input)).toThrow();
  });

  // 【補足】不正なバックアップ記録: 余計なキー、別セッションのバックアップを指すファイル名（'../'、'..\\'、'.'）、
  // 負数・無限大・安全な整数範囲外のバージョン、ISO 形式でない時刻、undefined や数値の failed。
  it.each([
    { ...backup, extra: true },
    { ...backup, backupFileName: '../other-session/backup' },
    { ...backup, backupFileName: '..\\other-session\\backup' },
    { ...backup, backupFileName: '.' },
    { ...backup, version: -1 },
    { ...backup, version: Infinity },
    { ...backup, version: Number.MAX_SAFE_INTEGER + 1 },
    { ...backup, backupTime: '2026-09-09' },
    { ...backup, failed: undefined },
    { ...backup, failed: 1 },
  ])('rejects malformed backup records', (invalidBackup) => {
    expect(() =>
      parseManagedToolFileHistoryBinding({
        ...binding,
        snapshots: [
          { ...snapshot, trackedFileBackups: { 'proof.txt': invalidBackup } },
        ],
      }),
    ).toThrow();
  });

  // 【補足】revision は 0 以上の安全な整数でなければならない。
  it.each([-1, 0.1, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects revision %s',
    (revision) => {
      expect(() =>
        parseManagedToolFileHistoryState({
          ownerSessionId,
          revision,
          snapshots: [],
        }),
      ).toThrow();
    },
  );

  // 【補足】循環参照（JSON 化できない）、上限（100 件）を超えるスナップショット数、全体サイズの上限超過を拒否する。
  it('rejects non-JSON values, excessive snapshots and oversized state', () => {
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    for (const input of [
      cycle,
      {
        ...binding,
        snapshots: Array.from({ length: 101 }, (_, i) => ({
          ...snapshot,
          promptId: String(i),
        })),
      },
      { ...binding, executionCwd: 'x'.repeat(1024 * 1024) },
    ])
      expect(() => parseManagedToolFileHistoryBinding(input)).toThrow();
  });

  // 【補足】promptId は 1〜128 文字で NUL 文字を含まない文字列でなければならない。
  it.each(['', 'x'.repeat(129), 'nul\0prompt', undefined])(
    'rejects invalid prompt ID',
    (promptId) => {
      expect(() => parseManagedToolFileHistoryPromptId(promptId)).toThrow();
    },
  );
});
