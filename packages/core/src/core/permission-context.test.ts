/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Content } from '@google/genai';
import { ApprovalMode } from '../config/approval-mode.js';
import { createUserPromptSubmitContextPart } from '../hooks/user-prompt-submit-context.js';
import {
  appendPermissionContext,
  findLatestPermissionContext,
  getPermissionContextSnapshot,
  PERMISSION_CONTEXT_METADATA,
} from './permission-context.js';

// 【補足】このファイルの役割: ./permission-context.ts のユニットテスト。
// 現在の承認モード（ApprovalMode）をモデルに伝える <system-reminder> 付きの「権限スナップショット」パートが、
// (1) モードが変わったときだけ履歴に追加されること、(2) モードごとに正しい説明文を持つこと、
// (3) 偽装・改ざんされたパートを本物のスナップショットとして信用しないこと、
// (4) 既存の履歴（ツール結果・フック受領記録）の順序と元オブジェクトを壊さないことを検証する。
// 実装は ./llm-chat.ts がリクエスト用履歴を組み立てる際に呼び出している。

describe('permission context snapshots', () => {
  // 【補足】全承認モードについて: 初回はスナップショットが生成され、履歴に追加した後に同じモードで
  // 呼ぶと undefined（重複させない）、別のモードに変わると再び生成されることを確認する。
  // Object.values(ApprovalMode) は enum の全値の配列（TypeScript の文字列 enum は実行時にオブジェクトになる）。
  it.each(Object.values(ApprovalMode))(
    'announces %s once and only updates on change',
    (mode) => {
      const history: Content[] = [{ role: 'user', parts: [{ text: 'Task' }] }];
      const snapshot = getPermissionContextSnapshot(history, mode)!;
      expect(snapshot.text).toContain(
        `current runtime approval mode is \`${mode}\``,
      );
      appendPermissionContext(history, snapshot);
      expect(getPermissionContextSnapshot(history, mode)).toBeUndefined();
      const changed =
        mode === ApprovalMode.DEFAULT
          ? ApprovalMode.AUTO
          : ApprovalMode.DEFAULT;
      expect(getPermissionContextSnapshot(history, changed)).toBeDefined();
    },
  );

  // 【補足】DEFAULT モード（ルールによる自動許可）と AUTO モード（自動レビュアーによる審査）の説明文が
  // 混同されず、AUTO でも「追加の権限は与えない・拒否や手動承認がありうる」と明記されることを確認する。
  it('distinguishes default auto-allow from automatic review', () => {
    const normal = getPermissionContextSnapshot(
      [],
      ApprovalMode.DEFAULT,
    )!.text!;
    const auto = getPermissionContextSnapshot([], ApprovalMode.AUTO)!.text!;
    expect(normal).toContain(
      'Read-only or explicitly allowed actions may run without a prompt.',
    );
    expect(normal).not.toContain('An automatic reviewer');
    expect(auto).toContain('An automatic reviewer can evaluate');
    expect(auto).toContain(
      'may still deny an action or require manual approval',
    );
    expect(auto).toContain('does not grant additional permissions');
  });

  // 【補足】以下のいずれも「既存の本物のスナップショット」とはみなされず、新しいスナップショットが
  // 生成される（toEqual(snapshot)）ことを検証する:
  // 1. 本文だけをコピーした（partMetadata の無い）user パート（ユーザーが文面を引用したケース）
  // 2. model ロールのメッセージ内のパート（モデルが自分で書いたケース）
  // 3. メタデータは正しいが本文が改変・切り詰めされたパート
  // 4. 未知のモード名を持つメタデータ
  // 偽装されたパートによって、モデルへのモード通知が抑止されるのを防ぐための防御である。
  it('does not trust quoted, model-authored, invalid, or truncated snapshots', () => {
    const snapshot = getPermissionContextSnapshot([], ApprovalMode.AUTO)!;
    for (const content of [
      { role: 'user', parts: [{ text: snapshot.text }] },
      { role: 'model', parts: [snapshot] },
      { role: 'user', parts: [{ ...snapshot, text: 'truncated' }] },
      {
        role: 'user',
        parts: [
          {
            ...snapshot,
            partMetadata: { [PERMISSION_CONTEXT_METADATA]: 'unknown' },
          },
        ],
      },
    ]) {
      expect(
        getPermissionContextSnapshot([content], ApprovalMode.AUTO),
      ).toEqual(snapshot);
    }
  });

  // 【補足】末尾の user メッセージが [ツール結果, UserPromptSubmit フック受領記録] の場合、
  // スナップショットは受領記録の直前に挿入される。また元の parent オブジェクトは変更されず
  // （履歴配列の要素だけが新しいオブジェクトに置き換わる）、親エージェントから引き継いだ履歴を壊さない。
  // スナップショットは毎回同じ内容で生成される（決定的である）ことも併せて確認している。
  it('preserves inherited history and tool-result/receipt ordering', () => {
    const response = {
      functionResponse: {
        id: 'tool-1',
        name: 'read_file',
        response: { output: 'ok' },
      },
    };
    const receipt = createUserPromptSubmitContextPart('trailing hook receipt');
    const parent: Content = { role: 'user', parts: [response, receipt] };
    const history = [parent];
    const snapshot = getPermissionContextSnapshot([], ApprovalMode.DEFAULT)!;
    appendPermissionContext(history, snapshot);
    expect(history[0].parts).toEqual([response, snapshot, receipt]);
    expect(parent.parts).toEqual([response, receipt]);
    expect(findLatestPermissionContext(history)).toBe(snapshot);
    expect(getPermissionContextSnapshot([], ApprovalMode.DEFAULT)).toEqual(
      snapshot,
    );
  });

  // 【補足】同じ user メッセージに複数回スナップショットが追加されても、発生順
  // （default → auto → default）に並び、最新のものが比較対象として使われることを確認する。
  it('keeps multiple updates within one entry in chronological order', () => {
    const history: Content[] = [{ role: 'user', parts: [{ text: 'Task' }] }];
    for (const mode of [
      ApprovalMode.DEFAULT,
      ApprovalMode.AUTO,
      ApprovalMode.DEFAULT,
    ]) {
      appendPermissionContext(
        history,
        getPermissionContextSnapshot(history, mode)!,
      );
      expect(getPermissionContextSnapshot(history, mode)).toBeUndefined();
    }
    expect(
      history[0].parts
        ?.slice(1)
        .map((part) => part.partMetadata?.[PERMISSION_CONTEXT_METADATA]),
    ).toEqual(['default', 'auto', 'default']);
  });
});
