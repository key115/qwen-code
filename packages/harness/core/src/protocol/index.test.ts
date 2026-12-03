/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SDKMessageSchema, WIRE_PROTOCOL_VERSION } from './index.js';
import type {
  SDKArtifactInfo,
  SDKArtifactUpdateMessage,
  SDKCommandsChangedMessage,
  SDKMessage,
} from './index.js';

// 【補足】このファイルの役割: プロトコル公開エントリ（packages/harness/core/src/protocol/index.ts）の
// 契約を検証するテスト。SDK 利用者（IDE 拡張や外部クライアント）が受け取る JSONL ワイヤープロトコル
// （CLI と SDK の間で 1 行 1 JSON でやり取りするメッセージ形式）の型と Zod スキーマを対象にする。
// 検証は 2 層に分かれている:
// 1. 型レベル（コンパイル時）: 下の定数群は `tsc` の型チェックでのみ意味を持つ。
//    「型エラーを期待する」特殊コメント（TypeScript の expect-error 指示）を付けた定数は、
//    「必須フィールドが欠けているので型エラーになるはず」という宣言で、もし型定義が緩んで
//    （フィールドが optional になって）エラーが出なくなると、逆に tsc が「不要な指示」として失敗する。Java でいえば「コンパイルが通らないこと」をテストする仕組み。
// 2. 実行時（vitest）: describe/it でバージョン文字列とスキーマの parse 結果を確認する。
// 型定義の本体は packages/harness/core/src/protocol/schemas/sdk-message.ts にある。

// 【補足】kind: 'changed'（変更されたファイル）の Artifact で、必須フィールドだけを持つ最小例。
// SDKArtifactInfo は共通部分と kind ごとの部分の交差型（&）+ 判別可能ユニオン（discriminated union）で、
// kind が 'changed' のときだけ additions / deletions / is_new が必須になる。
const minimalChangedArtifact: SDKArtifactInfo = {
  path: '/workspace/minimal.md',
  display_path: 'minimal.md',
  name: 'minimal.md',
  kind: 'changed',
  additions: 1,
  deletions: 0,
  is_new: true,
};

const minimalArtifactUpdate: SDKArtifactUpdateMessage = {
  type: 'system',
  subtype: 'artifacts_update',
  artifacts: [minimalChangedArtifact],
  uuid: '00000000-0000-4000-8000-000000000001',
  session_id: 'session-minimal',
};

// 【補足】artifacts_update メッセージが SDKMessage ユニオン型の一員として代入できることを、
// 型チェックだけで確認している（代入できなければコンパイルエラーになる）。
const minimalSDKMessage: SDKMessage = minimalArtifactUpdate;

// 【補足】スラッシュコマンド一覧の変更通知（commands_changed）も SDKMessage に代入できることを確認する。
const commandsChanged: SDKCommandsChangedMessage = {
  type: 'system',
  subtype: 'commands_changed',
  commands: [
    { name: 'review', description: 'Review code', argumentHint: '[path]' },
  ],
  uuid: '00000000-0000-4000-8000-000000000004',
  session_id: 'session-command-catalog',
};
const commandCatalogMessage: SDKMessage = commandsChanged;

// 【補足】ここから下は「必須フィールドが 1 つ欠けた値」を並べ、型エラーになることを確認する。
// 下に並ぶ各特殊コメント（expect-error 指示）の英文の訳:
// - artifacts_update には artifacts / uuid / session_id が必須。
// - すべての Artifact に path / display_path / name が必須。
// - kind: 'changed' の Artifact には additions / deletions / is_new が必須。
// （特殊コメントと直後の行の間にはコメントを挟めないため、訳はここにまとめている）
// @ts-expect-error artifacts is required on artifacts_update.
const missingArtifacts: SDKArtifactUpdateMessage = {
  type: 'system',
  subtype: 'artifacts_update',
  uuid: '00000000-0000-4000-8000-000000000002',
  session_id: 'session-missing-artifacts',
};

// @ts-expect-error uuid is required on artifacts_update.
const missingUuid: SDKArtifactUpdateMessage = {
  type: 'system',
  subtype: 'artifacts_update',
  artifacts: [],
  session_id: 'session-missing-uuid',
};

// @ts-expect-error session_id is required on artifacts_update.
const missingSessionId: SDKArtifactUpdateMessage = {
  type: 'system',
  subtype: 'artifacts_update',
  artifacts: [],
  uuid: '00000000-0000-4000-8000-000000000003',
};

// @ts-expect-error path is required on every Artifact.
const missingPath: SDKArtifactInfo = {
  display_path: 'missing-path.md',
  name: 'missing-path.md',
  kind: 'changed',
  additions: 1,
  deletions: 0,
  is_new: true,
};

// @ts-expect-error display_path is required on every Artifact.
const missingDisplayPath: SDKArtifactInfo = {
  path: '/workspace/missing-display-path.md',
  name: 'missing-display-path.md',
  kind: 'changed',
  additions: 1,
  deletions: 0,
  is_new: true,
};

// @ts-expect-error name is required on every Artifact.
const missingName: SDKArtifactInfo = {
  path: '/workspace/missing-name.md',
  display_path: 'missing-name.md',
  kind: 'changed',
  additions: 1,
  deletions: 0,
  is_new: true,
};

// @ts-expect-error additions is required on changed Artifacts.
const missingAdditions: SDKArtifactInfo = {
  path: '/workspace/missing-additions.md',
  display_path: 'missing-additions.md',
  name: 'missing-additions.md',
  kind: 'changed',
  deletions: 0,
  is_new: true,
};

// @ts-expect-error deletions is required on changed Artifacts.
const missingDeletions: SDKArtifactInfo = {
  path: '/workspace/missing-deletions.md',
  display_path: 'missing-deletions.md',
  name: 'missing-deletions.md',
  kind: 'changed',
  additions: 1,
  is_new: true,
};

// @ts-expect-error is_new is required on changed Artifacts.
const missingIsNew: SDKArtifactInfo = {
  path: '/workspace/missing-is-new.md',
  display_path: 'missing-is-new.md',
  name: 'missing-is-new.md',
  kind: 'changed',
  additions: 1,
  deletions: 0,
};

// 【補足】`void [...]` は、上の定数が「宣言されたが使われていない」として
// noUnusedLocals（未使用ローカル変数の禁止）や lint に引っかからないようにするための参照。実行時の意味はない。
void [
  minimalSDKMessage,
  missingArtifacts,
  missingUuid,
  missingSessionId,
  missingPath,
  missingDisplayPath,
  missingName,
  missingAdditions,
  missingDeletions,
  missingIsNew,
  commandCatalogMessage,
];

// 【補足】CLI が名乗るワイヤープロトコルのバージョンを固定値で確認する。
// SDK 側はこの値で互換性を判断するため、意図せず変わると接続先とのバージョン不一致を招く。
// プロトコルを変更したときは、このテストの期待値も意識的に更新する必要がある。
describe('WIRE_PROTOCOL_VERSION', () => {
  it('announces the SDK protocol version bundled with this CLI', () => {
    expect(WIRE_PROTOCOL_VERSION).toBe('1.5.0');
  });
});

// 【補足】公開エントリから Artifact 関連の型とスキーマが使えること、そして実行時の Zod スキーマ
// （SDKMessageSchema）が artifacts_update を正しく受け付けることを確認する。
// 任意フィールド（group / relative_path / size / mime / mtime）をすべて持つ 'changed' と、
// 追加フィールドを持たない 'presented' の 2 種類を混ぜ、parse 後に値が欠落・変形しないこと（toEqual）を見る。
// 型定義と Zod スキーマは別々に書かれているので、両者のずれをこのテストで検出する。
describe('Artifact protocol public entry', () => {
  it('exports Artifact types and accepts artifacts_update as an SDKMessage', () => {
    const artifacts: readonly SDKArtifactInfo[] = [
      {
        path: '/workspace/report.md',
        display_path: 'report.md',
        name: 'report.md',
        group: { key: 'outputs', name: 'Outputs' },
        relative_path: 'report.md',
        size: 128,
        mime: 'text/markdown',
        mtime: 1_787_000_000_000,
        kind: 'changed',
        additions: 8,
        deletions: 2,
        is_new: false,
      },
      {
        path: '/workspace/chart.png',
        display_path: 'chart.png',
        name: 'chart.png',
        kind: 'presented',
      },
    ];
    const update: SDKArtifactUpdateMessage = {
      type: 'system',
      subtype: 'artifacts_update',
      artifacts,
      uuid: '00000000-0000-4000-8000-000000000000',
      session_id: 'session-1',
    };
    const message: SDKMessage = update;

    expect(SDKMessageSchema().parse(message)).toEqual(update);
  });
});
