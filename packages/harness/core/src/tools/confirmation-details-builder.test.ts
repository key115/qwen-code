/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: confirmation-details-builder.ts のテスト。
// - buildConfirmationDetails(): ツール実行前の「許可確認」ダイアログ用の詳細（差分など）を組み立てる。
//   cli/src/ui/session/localTuiSessionAdapter.ts などから呼ばれる。
// - projectConfirmationDetailsForExternalUse(): その詳細を SDK / 外部ホストへ送る前に、
//   サイズ上限（DEFAULT_MAX_WIRE_CONFIRMATION_DETAILS_BYTES）内に収まるよう切り詰める。
//   cli/src/headless/controlStream.ts から呼ばれる。巨大ファイルの編集で通信メッセージが肥大化するのを防ぐ。
import { describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { EditTool } from './edit.js';
import {
  buildConfirmationDetails,
  DEFAULT_MAX_WIRE_CONFIRMATION_DETAILS_BYTES,
  projectConfirmationDetailsForExternalUse,
} from './confirmation-details-builder.js';
import type { SerializableConfirmationDetails } from './confirmation-details.js';

// 【補足】テスト用の edit 型確認詳細を作るヘルパー。overrides で一部フィールドだけ差し替える。
// originalContent は null（新規ファイル）も明示的に渡せるよう、`??` ではなく `'originalContent' in overrides` で判定している
// （`??` だと null が既定値 'old body' に置き換わってしまうため）。
function editDetails(overrides: {
  originalContent?: string | null;
  newContent?: string;
  fileDiff?: string;
}): SerializableConfirmationDetails {
  return {
    type: 'edit',
    title: 'Edit big.html',
    fileName: 'big.html',
    filePath: '/tmp/big.html',
    fileDiff: overrides.fileDiff ?? '--- a\n+++ b\n',
    originalContent:
      'originalContent' in overrides ? overrides.originalContent! : 'old body',
    newContent: overrides.newContent ?? 'new body',
    diffStat: {
      model_added_lines: 1,
      model_removed_lines: 1,
      model_added_chars: 8,
      model_removed_chars: 8,
      user_added_lines: 0,
      user_removed_lines: 0,
      user_added_chars: 0,
      user_removed_chars: 0,
    },
  };
}

// 【補足】切り詰め後の文字列から、末尾に付く '... [truncated ...]' 形式のマーカーより前（プレビュー本体）を取り出す。
function previewBeforeMarker(value: string): string {
  return value.split('\n... [')[0];
}

describe('Edit confirmation details', () => {
  // 【補足】一時ディレクトリに実ファイルを作り、replace_all: true の編集で
  // ファイル内のすべての 'old' が置換された新内容が確認詳細に入ることを確認する。
  // 2 つの 'old' を 10 行離して置くことで、最初の一致付近だけを読む最適化で 2 個目を取りこぼしていないかを検証している。
  // EditTool には空オブジェクトを Config として渡す（この経路では設定を参照しないため）。
  it('previews all replacements when replace_all is true', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'edit-confirmation-'));
    try {
      const filePath = path.join(dir, 'example.txt');
      const original = ['old', ...Array(10).fill('context'), 'old'].join('\n');
      await writeFile(filePath, original);

      const details = await buildConfirmationDetails(
        new EditTool({} as Config),
        {
          file_path: filePath,
          old_string: 'old',
          new_string: 'new',
          replace_all: true,
        },
        undefined,
      );
      expect(details).toMatchObject({
        type: 'edit',
        originalContent: original,
        newContent: original.replaceAll('old', 'new'),
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('projectConfirmationDetailsForExternalUse', () => {
  // 【補足】上限内なら新しいオブジェクトを作らず同じ参照を返す（toBe は参照の同一性を比較する）。
  it('passes details through untouched within the budget', () => {
    const details = editDetails({});
    expect(projectConfirmationDetailsForExternalUse(details)).toBe(details);
  });

  it('passes undefined through', () => {
    expect(projectConfirmationDetailsForExternalUse(undefined)).toBeUndefined();
  });

  // 【補足】3 フィールドとも 400KB の巨大な edit 詳細を投影すると:
  // - truncated フラグが立つ
  // - ファイル名・パス・差分統計などの構造的なフィールドは残る
  // - 本文系フィールドはマーカー付きで 128KiB 未満に切り詰められ、全体の JSON も上限未満になる
  it('bounds edit details that exceed the budget', () => {
    const details = editDetails({
      originalContent: 'o'.repeat(400_000),
      newContent: 'n'.repeat(400_000),
      fileDiff: 'd'.repeat(400_000),
    });

    const projected = projectConfirmationDetailsForExternalUse(details);
    expect(projected).not.toBe(details);
    expect(projected.type).toBe('edit');
    if (projected.type !== 'edit') return;

    expect(projected.truncated).toBe(true);
    // Structural fields survive so hosts can still label the approval.
    // 構造的なフィールドは残るので、ホスト側は承認ダイアログに見出しを付けられる。
    expect(projected.fileName).toBe('big.html');
    expect(projected.filePath).toBe('/tmp/big.html');
    expect(projected.diffStat).toMatchObject({ model_added_lines: 1 });

    for (const field of [
      projected.fileDiff,
      projected.originalContent,
      projected.newContent,
    ]) {
      expect(field).not.toBeNull();
      expect(field).toContain('truncated for SDK transport');
      expect(Buffer.byteLength(field!, 'utf8')).toBeLessThan(128 * 1024);
    }

    const serialized = Buffer.byteLength(
      JSON.stringify(projected),
      'utf8',
    );
    expect(serialized).toBeLessThan(
      DEFAULT_MAX_WIRE_CONFIRMATION_DETAILS_BYTES,
    );
  });

  // 【補足】originalContent が null（新規作成）の場合は、切り詰め処理で文字列に変えず null のまま保つ。
  it('keeps a null originalContent null when projecting', () => {
    const details = editDetails({
      originalContent: null,
      newContent: 'n'.repeat(400_000),
    });
    const projected = projectConfirmationDetailsForExternalUse(details);
    if (projected?.type !== 'edit') throw new Error('expected edit details');
    expect(projected.originalContent).toBeNull();
    expect(projected.truncated).toBe(true);
  });

  // 【補足】一律に切り詰めるのではなく、上限を超えた大きいフィールドだけを切り詰めることを確認する。
  it('leaves small fields untruncated when only one field is oversized', () => {
    const smallDiff = '--- a\n+++ b\n+new\n';
    const details = editDetails({
      originalContent: 'o'.repeat(400_000),
      fileDiff: smallDiff,
    });
    const projected = projectConfirmationDetailsForExternalUse(details);
    if (projected?.type !== 'edit') throw new Error('expected edit details');
    expect(projected.fileDiff).toBe(smallDiff);
    expect(projected.newContent).toBe('new body');
    expect(projected.originalContent).toContain('truncated for SDK transport');
  });

  // 【補足】UTF-8 で 2 バイトの 'é' を並べ、バイト数で切る際に文字の途中で切って
  // 置換文字 U+FFFD（文字化けの '�'）が生じないことを検証する。
  it('does not split multi-byte code points at the cut', () => {
    const details = editDetails({
      originalContent: null,
      newContent: 'é'.repeat(200_000),
    });
    const projected = projectConfirmationDetailsForExternalUse(details);
    if (projected?.type !== 'edit') throw new Error('expected edit details');
    const preview = previewBeforeMarker(projected.newContent);
    expect(preview.length).toBeGreaterThan(0);
    expect(preview.charCodeAt(preview.length - 1)).not.toBe(0xfffd);
    // 2-byte chars: a 32 KiB byte cap holds 16 Ki chars, never a half char.
    // 2 バイト文字なので、32KiB のバイト上限には 16Ki 文字が収まり、半端な文字は決して入らない。
    expect(preview).toBe('é'.repeat(preview.length));
  });

  // 【補足】切り詰め対象は edit 型のみ。exec（シェルコマンド）型などは上限超えでもそのまま返す。
  it('leaves over-budget non-edit details unchanged', () => {
    const details: SerializableConfirmationDetails = {
      type: 'exec',
      title: 'Run command',
      command: 'x'.repeat(400_000),
      rootCommand: 'x',
      rootCommands: ['x'],
    };
    expect(projectConfirmationDetailsForExternalUse(details)).toBe(details);
  });
});
