/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import type {
  DaemonChannelInstanceSnapshot,
  DaemonChannelTypeDescriptor,
} from '@qwen-code/sdk/daemon';
import {
  effectiveSessionScope,
  multiSessionCompatibilityError,
} from './config-utils.js';

// 【補足】このファイルの役割: デーモン側（config-utils.ts の effectiveSessionScope）と Web Shell 側
// （packages/web-shell/client/components/channels/channel-editor-state.ts の createChannelEditorDraft）で、
// チャネルのセッションスコープ（会話をどの単位で 1 セッションにまとめるか: user / thread / chat_thread / single）
// の決定結果が一致することを確かめる「パリティ（同等性）テスト」。
// 同じ規則が 2 か所に重複実装されているため、片方だけ変更されたときにここで検出する。

// The Web Shell editor re-derives the multiSession-forced scope instead of
// importing the daemon rule (it is browser code; the SDK is the only shared
// boundary). This test is the coupling: the client copy must resolve the same
// scope the daemon does, or the editor pre-fills a value the store then
// rejects with multiSessionCompatibilityError. See
// packages/web-shell/client/components/channels/channel-editor-state.ts.
//
// The client module is loaded through a runtime path rather than a static
// import so cli's composite TypeScript program does not have to list a
// browser file that lives outside this package.
// Web Shell のエディターはブラウザー用コードで共通の境界が SDK だけなので、デーモンの規則をインポートせず multiSession が強制するスコープを求め直す。
// ここで両者の結果を比較し、ストアが multiSessionCompatibilityError で拒否する値をエディターが初期表示するのを防ぐ。
// packages/web-shell/client/components/channels/channel-editor-state.ts を参照。
// CLI の複合 TypeScript プロジェクトで外部のブラウザーファイルの列挙が不要なよう、静的インポートせず実行時にパスからクライアントのモジュールを読み込む。
const clientModulePath = fileURLToPath(
  new URL(
    '../../../../web-shell/client/components/channels/channel-editor-state.ts',
    import.meta.url,
  ),
);

// 【補足】動的 import の戻り値は型が付かないため、使う関数のシグネチャだけを手書きした型でキャストする。
type ClientDraftModule = {
  createChannelEditorDraft: (
    descriptor: unknown,
    instance?: unknown,
  ) => { values: Record<string, string | boolean> };
};

// 【補足】文字列リテラル型のユニオン。Java の enum に近いが、実体はただの文字列で、undefined（既定値なし）も含む。
type ScopeDefault = 'user' | 'thread' | 'chat_thread' | 'single' | undefined;

// 【補足】テスト用のチャネル種別記述子（descriptor）を作る。sessionScope 列挙フィールドの default に
// プラグイン既定値を入れ（undefined なら default 自体を付けない）、multiSession 真偽フィールドも持たせる。
function descriptorFor(defaultSessionScope: ScopeDefault) {
  const field: Record<string, unknown> = {
    key: 'sessionScope',
    label: 'Session scope',
    kind: 'enum',
    required: true,
    options: [
      { value: 'user', label: 'Per user and chat' },
      { value: 'thread', label: 'Per thread' },
      { value: 'chat_thread', label: 'Per chat and thread' },
      { value: 'single', label: 'One shared session' },
    ],
  };
  if (defaultSessionScope !== undefined) field['default'] = defaultSessionScope;
  return {
    type: 'qq',
    displayName: 'QQ',
    manageable: true,
    fields: [
      field,
      { key: 'multiSession', label: 'Named sessions', kind: 'boolean' },
    ],
  } as unknown as DaemonChannelTypeDescriptor;
}

// 【補足】保存済み設定（rawConfig）を持つ停止中のチャネルインスタンスのスナップショットを作る。
function instanceFor(
  rawConfig: Record<string, unknown>,
): DaemonChannelInstanceSnapshot {
  return {
    name: 'parity-bot',
    config: { type: 'qq', ...rawConfig },
    secrets: {},
    startsWithServe: false,
    runtime: { state: 'stopped' },
  } as unknown as DaemonChannelInstanceSnapshot;
}

// 【補足】検証ケース一覧: プラグイン既定値（thread / chat_thread / なし）× multiSession の有無、
// および「明示的に保存されたスコープが強制スコープより優先される」ケース。
const CASES: Array<{
  label: string;
  pluginDefault: ScopeDefault;
  rawConfig: Record<string, unknown>;
  multiSession: boolean;
}> = [
  {
    label: 'plugin default thread, no stored scope',
    pluginDefault: 'thread',
    rawConfig: {},
    multiSession: false,
  },
  {
    label: 'plugin default chat_thread, no stored scope',
    pluginDefault: 'chat_thread',
    rawConfig: {},
    multiSession: false,
  },
  {
    label: 'plugin declares no default, no stored scope',
    pluginDefault: undefined,
    rawConfig: {},
    multiSession: false,
  },
  {
    // The case this PR fixed: the legacy `field.default === 'thread'` branch
    // returns 'thread' for an existing multiSession instance, which the store
    // rejects, so the client must apply the forced scope first.
    // 今回修正したケース。
    // 既存の multiSession で従来の field.default === 'thread' の分岐はストアが拒否する thread を返すため、先に強制スコープを適用する。
    label: 'plugin default thread, multiSession, no stored scope',
    pluginDefault: 'thread',
    rawConfig: {},
    multiSession: true,
  },
  {
    label: 'plugin default chat_thread, multiSession, no stored scope',
    pluginDefault: 'chat_thread',
    rawConfig: {},
    multiSession: true,
  },
  {
    label: 'plugin declares no default, multiSession, no stored scope',
    pluginDefault: undefined,
    rawConfig: {},
    multiSession: true,
  },
  {
    label: 'explicit stored scope wins over a forced scope',
    pluginDefault: 'chat_thread',
    rawConfig: { sessionScope: 'chat_thread' },
    multiSession: true,
  },
];

// 【補足】各ケースで次を行う:
//   1. Web Shell のモジュールを実行時に動的 import する
//   2. デーモン側 effectiveSessionScope でスコープを求める
//   3. Web Shell 側 createChannelEditorDraft でエディターの初期値を作る
//   4. 両者の sessionScope が一致すること、保存値が無い場合はその値がストアの検証を通ることを確認する
// it.each の '$label' はケースオブジェクトの label プロパティをテスト名に埋め込む書式。
describe('web-shell/daemon session scope parity', () => {
  it.each(CASES)('$label', async (testCase) => {
    const { createChannelEditorDraft } = (await import(
      clientModulePath
    )) as ClientDraftModule;
    const rawConfig = {
      ...testCase.rawConfig,
      ...(testCase.multiSession ? { multiSession: true } : {}),
    };
    const daemonScope = effectiveSessionScope(
      rawConfig,
      testCase.multiSession,
      {
        defaultSessionScope: testCase.pluginDefault,
      },
    );
    const draft = createChannelEditorDraft(
      descriptorFor(testCase.pluginDefault),
      instanceFor(rawConfig),
    );

    expect(draft.values['sessionScope']).toBe(daemonScope);
    // When the editor pre-fills (nothing stored), the store's own check must
    // accept the value; that rejection is the failure the client copy exists
    // to prevent. An explicit stored scope is preserved on both sides and the
    // store is expected to reject it, so parity is the only claim there.
    // 記録済みの値がなくエディターが初期値を入れる場合、ストアの検証が受け付ける値にする。
    // 記録済みの明示スコープは双方で保持し、ストアが拒否すること自体は想定どおりなので、その場合に確かめるのは両者の一致だけ。
    if (testCase.rawConfig['sessionScope'] === undefined) {
      expect(
        multiSessionCompatibilityError(testCase.label, {
          multiSession: testCase.multiSession,
          sessionScope: draft.values['sessionScope'],
        } as unknown as Parameters<typeof multiSessionCompatibilityError>[1]),
      ).toBeUndefined();
    }
  });
});
