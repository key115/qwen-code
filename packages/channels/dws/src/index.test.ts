/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: DWS（DingTalk Workspace）チャンネルのプラグイン定義（index.ts の `plugin`）を
// 検証するテスト。plugin はチャンネル種別名・表示名・管理画面で編集できる設定項目（management.fields）・
// 設定値の検証関数（management.validateConfig）を公開しており、チャンネル基盤がこれを読み込んで
// 設定 UI の表示や設定保存前のチェックに使う。validateConfig は問題なしなら undefined、
// 問題があればエラーメッセージ文字列を返す契約なので、テストは toBeUndefined / toContain で判定している。
import { describe, expect, it } from 'vitest';
import { plugin } from './index.js';

describe('DWS channel plugin', () => {
  // 【補足】既存の DingTalk チャンネルとは別の 'dws' 種別として登録されること、セッション単位が
  // チャットスレッド単位であること、必須設定がない（dws CLI のログイン状態を使うため）こと、
  // 管理画面に出す設定項目とその並び順を固定で確認する。
  // `?.` はオプショナルチェーン（management が undefined なら式全体が undefined）。
  it('registers a standalone DWS channel without replacing DingTalk', () => {
    expect(plugin.channelType).toBe('dws');
    expect(plugin.displayName).toBe('DingTalk Workspace');
    expect(plugin.defaultSessionScope).toBe('chat_thread');
    expect(plugin.requiredConfigFields).toBeUndefined();
    expect(plugin.management?.fields.map((field) => field.key)).toEqual([
      'profile',
      'groupPolicy',
      'privatePolicy',
      'allowedUsers',
      'quotePrivateReply',
      'quoteGroupReply',
      'watchTodos',
      'startReaction',
      'endReaction',
    ]);
  });

  // 【補足】空の設定（すべて既定値: @メンションされたメッセージのみ受信）が妥当と判定されること。
  it('accepts the default @ message source', () => {
    expect(plugin.management?.validateConfig?.({})).toBeUndefined();
  });

  // 【補足】it.each は同じテストを引数違いで繰り返す（JUnit の @ParameterizedTest 相当）。%s に値が入る。
  // 返信時に元メッセージを引用するかのスイッチが boolean 項目として公開され、
  // 未指定/true/false は受理、文字列 'false'・数値 0・null のような「それっぽい値」は拒否されることを確認する。
  it.each(['quotePrivateReply', 'quoteGroupReply'])(
    'exposes and validates the %s switch',
    (field) => {
      expect(
        plugin.management?.fields.find((entry) => entry.key === field),
      ).toMatchObject({ kind: 'boolean' });
      for (const value of [undefined, false, true]) {
        expect(
          plugin.management?.validateConfig?.({ [field]: value }),
        ).toBeUndefined();
      }
      for (const value of ['false', 0, null]) {
        expect(
          plugin.management?.validateConfig?.({ [field]: value }),
        ).toContain(`${field} must be a boolean`);
      }
    },
  );

  // 【補足】個人チャットの受付ポリシー 4 種（無効/ペアリング/許可リスト/全員可）が選択肢として出て、
  // 既定値がペアリング（初回に承認手続きを経たユーザーのみ受け付ける）であること。
  it('exposes all four private policies with pairing as the new default', () => {
    expect(
      plugin.management?.fields.find((field) => field.key === 'privatePolicy'),
    ).toMatchObject({
      kind: 'enum',
      default: 'pairing',
      options: [
        { value: 'disabled', label: 'Disabled' },
        { value: 'pairing', label: 'Pairing' },
        { value: 'allowlist', label: 'Allowlist' },
        { value: 'open', label: 'Open' },
      ],
    });
  });

  // 【補足】グループ・個人とも既定はペアリングで、安全側（誰でも使える open ではない）に倒していることを確認。
  // ToDo 監視（watchTodos）は既定値なし＝明示的に有効化しない限りオフ。
  it('defaults sender and group access to pairing', () => {
    const groupPolicy = plugin.management?.fields.find(
      (field) => field.key === 'groupPolicy',
    );
    expect(groupPolicy?.default).toBe('pairing');
    expect(groupPolicy?.options?.map((option) => option.value)).toEqual([
      'pairing',
      'allowlist',
      'open',
      'disabled',
    ]);
    expect(
      plugin.management?.fields.find((field) => field.key === 'privatePolicy')
        ?.default,
    ).toBe('pairing');
    expect(
      plugin.management?.fields.find((field) => field.key === 'watchTodos')
        ?.default,
    ).toBeUndefined();
  });

  // 【補足】処理開始/終了時にメッセージへ付けるリアクション（絵文字）の設定。開始の既定は 🤔、終了は既定なし。
  // 絵文字でも DingTalk のテキストリアクション名（'赞' = いいね）でも文字列なら受理し、非文字列は拒否する。
  it('exposes configurable task reactions', () => {
    expect(
      plugin.management?.fields.find((field) => field.key === 'startReaction')
        ?.default,
    ).toBe('🤔');
    expect(
      plugin.management?.fields.find((field) => field.key === 'endReaction')
        ?.default,
    ).toBeUndefined();
    expect(
      plugin.management?.validateConfig?.({
        startReaction: '👏',
        endReaction: '赞',
      }),
    ).toBeUndefined();
    expect(plugin.management?.validateConfig?.({ startReaction: 1 })).toContain(
      'startReaction must be a string',
    );
    expect(
      plugin.management?.validateConfig?.({ endReaction: false }),
    ).toContain('endReaction must be a string');
  });

  // 【補足】旧バージョンで使っていた設定キー（imUserIds 等）が残っていてもエラーにしない（後方互換）。
  // 既存ユーザーの設定ファイルを読み込んだときにチャンネルが起動不能になるのを防ぐ。
  it('ignores removed source settings', () => {
    expect(
      plugin.management?.validateConfig?.({ imUserIds: 'legacy-user' }),
    ).toBeUndefined();
    expect(
      plugin.management?.validateConfig?.({ imGroupIds: 'legacy-group' }),
    ).toBeUndefined();
    expect(
      plugin.management?.validateConfig?.({ disableAtMessages: 'legacy' }),
    ).toBeUndefined();
  });

  // 【補足】ツール実行の承認モードは default / plan / yolo のみ許可し、'auto' などは拒否する。
  it('allows yolo approval mode', () => {
    expect(
      plugin.management?.validateConfig?.({
        approvalMode: 'yolo',
      }),
    ).toBeUndefined();
    expect(
      plugin.management?.validateConfig?.({ approvalMode: 'auto' }),
    ).toContain('require approvalMode');
  });

  // 【補足】profile に複数のログインプロファイル（カンマ区切り）を指定すると曖昧なので拒否する。
  // watchTodos は真偽値必須で、文字列 'true' は拒否する。
  it('rejects ambiguous profiles and invalid todo inputs', () => {
    expect(
      plugin.management?.validateConfig?.({ profile: 'corp:a,corp:b' }),
    ).toContain('exactly one login profile');
    expect(
      plugin.management?.validateConfig?.({ watchTodos: 'true' }),
    ).toContain('must be a boolean');
  });
});
