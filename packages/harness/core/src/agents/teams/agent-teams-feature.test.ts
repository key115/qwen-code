/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-teams-feature.ts（エージェントチーム機能の有効判定とチーム名の導出）のテスト。
// 機能は環境変数 ENV_AGENT_TEAMS によるオプトインで、さらにエージェントセッション機能
// （ENV_ENABLE_AGENT_SESSIONS）が有効でないとプロセス内チームメイトは使えない、という組み合わせを確認する。
// vi.stubEnv() はテスト中だけ環境変数を差し替える Vitest の機能で、afterEach の unstubAllEnvs() で元に戻す。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ENV_AGENT_TEAMS, ENV_ENABLE_AGENT_SESSIONS } from '../../config/brand.js';
import {
  deriveSessionTeamName,
  isAgentTeamsEnabled,
  isInProcessTeammateFeatureEnabled,
} from './agent-teams-feature.js';

describe('agent teams feature', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】環境変数が空なら、チーム機能もプロセス内チームメイト機能も無効（既定はオフ）であることを検証する。
  it('is disabled by default', () => {
    vi.stubEnv(ENV_AGENT_TEAMS, '');

    expect(isAgentTeamsEnabled()).toBe(false);
    expect(isInProcessTeammateFeatureEnabled()).toBe(false);
  });

  // 【補足】it.each は同じテストを値を変えて繰り返す仕組み（JUnit の @ParameterizedTest に相当）。
  // '1' と 'true' のどちらでも有効と判定されることを検証する。%s はテスト名に値を埋め込むプレースホルダー。
  it.each(['1', 'true'])('accepts %s as an enabled value', (value) => {
    vi.stubEnv(ENV_AGENT_TEAMS, value);

    expect(isAgentTeamsEnabled()).toBe(true);
    expect(isInProcessTeammateFeatureEnabled()).toBe(true);
  });

  // 【補足】チーム機能が有効でも、エージェントセッション機能を '0' で無効化すると
  // プロセス内チームメイトは使えない（isInProcessTeammateFeatureEnabled が false）ことを検証する。
  // チームメイトはバックグラウンドで動くエージェントセッションを前提としているため。
  it('requires agent sessions to remain enabled', () => {
    vi.stubEnv(ENV_AGENT_TEAMS, '1');
    vi.stubEnv(ENV_ENABLE_AGENT_SESSIONS, '0');

    expect(isAgentTeamsEnabled()).toBe(true);
    expect(isInProcessTeammateFeatureEnabled()).toBe(false);
  });

  // 【補足】セッション ID からのチーム名導出が決定的（同じ入力なら常に同じ出力）であることを検証する。
  // 英数字以外（ハイフン）を除いた先頭 8 文字を使う。セッションを再開（resume）しても同じ ID から
  // 同じチーム名になるので、前回のチームの名簿・受信箱をそのまま引き継げる。
  it('uses the same session-derived team identity after resume', () => {
    expect(
      deriveSessionTeamName('1526a591-42e7-43eb-a371-14b709518ccc'),
    ).toBe('session-1526a591');
  });
});
