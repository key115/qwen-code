/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  CHANNEL_STARTUP_PROFILE_META_KEY,
  type ChannelStartupProfileV1,
} from './bridgeTypes.js';
import { getChannelStartupProfileAttributes } from './channel-startup-profile.js';

// 【補足】このファイルの役割: channel-startup-profile.ts の getChannelStartupProfileAttributes()
// （ACP 子プロセスが initialize 応答の `_meta` に載せる「起動プロファイル」＝各起動フェーズの所要ミリ秒を
// 検証し、テレメトリーのスパン属性に変換する関数）の単体テスト。
// 引数は（応答, デーモンの受信時刻 receivedAtEpochMs, initialize タイムアウト）。
// 子プロセスからの値は信用できない入力なので、版違い・NaN・無限大・負数・上限（10 分）超過・
// 時計のずれによる不正な転送時間が、属性から除外されることを確認する。

// 【補足】すべて妥当な値を持つ v1 プロファイルを毎回新しく作るファクトリー
// （テストごとに一部を書き換えても他のテストに影響しないよう、共有定数にしていない）。
function makeProfile(): ChannelStartupProfileV1 {
  return {
    v: 1,
    complete: true,
    responseBuiltAtEpochMs: 1_000,
    processToResponseMs: 900,
    phases: {
      processToProfilerReadyMs: 100,
      geminiImportMs: 200,
      argsParseMs: 10,
      settingsLoadMs: 20,
      configConstructionMs: 30,
      appInitializationMs: 40,
      acpImportMs: 50,
      bootstrapConfigInitializationMs: 300,
      transportSetupMs: 10,
      initializeHandlerMs: 1,
      unattributedMs: 139,
    },
    config: {
      extensionsInitialMs: 20,
      hooksMs: 30,
      skillsMs: 40,
      extensionsFinalMs: 20,
      hierarchicalMemoryMs: 30,
      toolRegistryMs: 80,
      ripgrepProbeMs: 50,
      toolWarmupMs: 20,
      otherMs: 60,
    },
  };
}

// 【補足】プロファイルを initialize 応答の `_meta[CHANNEL_STARTUP_PROFILE_META_KEY]` に包む。
// `[KEY]: value` は計算されたプロパティ名（computed property name）で、定数の値をキー名に使う構文。
function makeResponse(profile: unknown): Record<string, unknown> {
  return {
    _meta: {
      [CHANNEL_STARTUP_PROFILE_META_KEY]: profile,
    },
  };
}

describe('channel startup profile parsing', () => {
  // 【補足】正常系: camelCase のキーが snake_case の固定属性名（`qwen-code.daemon.acp_startup.*`）に
  // 変換されること、受信時刻 1007 − 応答組み立て時刻 1000 = 7 ms が response_transport_ms になることを確認。
  // toMatchObject は指定したキーだけを部分一致で検証する。
  it('maps a valid profile to fixed span attributes', () => {
    const attributes = getChannelStartupProfileAttributes(
      makeResponse(makeProfile()),
      1_007,
      10_000,
    );

    expect(attributes).toMatchObject({
      'qwen-code.daemon.acp_startup.profile.version': 1,
      'qwen-code.daemon.acp_startup.profile.complete': true,
      'qwen-code.daemon.acp_startup.child.process_to_response_ms': 900,
      'qwen-code.daemon.acp_startup.child.unattributed_ms': 139,
      'qwen-code.daemon.acp_startup.phase.gemini_import_ms': 200,
      'qwen-code.daemon.acp_startup.config.ripgrep_probe_ms': 50,
      'qwen-code.daemon.acp_startup.response_transport_ms': 7,
    });
  });

  // 【補足】プロファイル自体が無い応答、または未対応の版（v: 2）なら undefined（属性を一切付けない）。
  // 古い/新しい子プロセスと組み合わせても誤った値を記録しないため。
  it('ignores missing and unsupported profiles', () => {
    expect(
      getChannelStartupProfileAttributes({}, 1_000, 10_000),
    ).toBeUndefined();
    expect(
      getChannelStartupProfileAttributes(
        makeResponse({ ...makeProfile(), v: 2 }),
        1_000,
        10_000,
      ),
    ).toBeUndefined();
  });

  // 【補足】不正な値（NaN・正の無限大・負数・上限 600,000 ms 超過）を含むフィールドは属性から個別に
  // 除外され、プロファイル全体は complete=false（部分的）と記録されることを確認。
  // 未知の追加フィールド（extra）は無視され、エラーにはならない。
  it('omits invalid values and marks a partial profile incomplete', () => {
    const profile = makeProfile();
    profile.phases.geminiImportMs = Number.NaN;
    profile.phases.argsParseMs = Number.POSITIVE_INFINITY;
    profile.config.toolRegistryMs = -1;
    profile.config.toolWarmupMs = 600_001;

    const attributes = getChannelStartupProfileAttributes(
      makeResponse({ ...profile, extra: 'ignored' }),
      1_007,
      10_000,
    );

    expect(attributes?.['qwen-code.daemon.acp_startup.profile.complete']).toBe(
      false,
    );
    expect(attributes).not.toHaveProperty(
      'qwen-code.daemon.acp_startup.phase.gemini_import_ms',
    );
    expect(attributes).not.toHaveProperty(
      'qwen-code.daemon.acp_startup.phase.args_parse_ms',
    );
    expect(attributes).not.toHaveProperty(
      'qwen-code.daemon.acp_startup.config.tool_registry_ms',
    );
    expect(attributes).not.toHaveProperty(
      'qwen-code.daemon.acp_startup.config.tool_warmup_ms',
    );
  });

  // 【補足】子の応答組み立て時刻（2000）がデーモンの受信時刻（1000）より後になる＝プロセス間の
  // 時計のずれで転送時間が負になる場合、response_transport_ms を記録しないことを確認。
  it('omits an invalid cross-process transport estimate', () => {
    const profile = makeProfile();
    profile.responseBuiltAtEpochMs = 2_000;

    const attributes = getChannelStartupProfileAttributes(
      makeResponse(profile),
      1_000,
      10_000,
    );

    expect(attributes).not.toHaveProperty(
      'qwen-code.daemon.acp_startup.response_transport_ms',
    );
  });
});
