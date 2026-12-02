/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  ChannelConfigFieldDescriptor,
  ChannelConfigFieldKind,
  ChannelConfigNestedFieldDescriptor,
} from '@qwen-code/channel-base';
import type {
  DaemonChannelConfigFieldDescriptor,
  DaemonChannelConfigFieldKind,
  DaemonChannelConfigNestedFieldDescriptor,
  DaemonChannelTypeDescriptor,
} from '@qwen-code/sdk/daemon';
import { supportedChannelCatalog } from './channel-registry.js';
import type { ChannelTypeDescriptor } from './channel-registry.js';

// 【補足】このファイルの役割: チャネル設定フォームの記述子（descriptor）型が、
// packages/channels/base（チャネル実装側の型）と packages/sdk の daemon エクスポート
// （SDK 利用者・Web Shell が受け取る通信上の型）で二重定義されているため、両者がずれていないことを固定する。
// 1. 型レベル: MirrorMatches で 2 つの型が「完全に同一」かをコンパイル時に判定する。
// 2. 値レベル: supportedChannelCatalog()（channel-registry.ts）が実際に返す組み込みチャネルの記述子が、
//    SDK 側で定義された通信形式（許可されたキーと値の種類）に収まっているかを実行時に検証する。
// どちらかがずれると、デーモンの /channels 系 API の応答を SDK 側で正しく解釈できなくなる。

// 【補足】2 つの型が双方向に同一かを判定する型レベルの関数（条件型 conditional type を使う定番の技法）。
// 単純な `Source extends Target` だと片方向の代入可能性しか見ないが、ジェネリック関数型同士を比較すると
// TypeScript はそれぞれの型を「同一」として扱えるかを厳密に比べるため、オプショナル性や readonly の違いも検出できる。
// Java にはない、型だけで計算する仕組み。結果は true / false のリテラル型になる。

type MirrorMatches<Source, Target> =
  (<T>() => T extends Source ? 1 : 2) extends <T>() => T extends Target ? 1 : 2
    ? true
    : false;

type FieldKindsMatch = MirrorMatches<
  ChannelConfigFieldKind,
  DaemonChannelConfigFieldKind
>;
type FieldDescriptorsMatch = MirrorMatches<
  ChannelConfigFieldDescriptor,
  DaemonChannelConfigFieldDescriptor
>;
type NestedFieldDescriptorsMatch = MirrorMatches<
  ChannelConfigNestedFieldDescriptor,
  DaemonChannelConfigNestedFieldDescriptor
>;
type CatalogEnvelopesMatch = MirrorMatches<
  ChannelTypeDescriptor,
  DaemonChannelTypeDescriptor
>;

// 【補足】通信上で許可されるフィールド種別の一覧（channel-registry.ts の FIELD_KINDS と同じ集合）。
const FIELD_KINDS: readonly ChannelConfigFieldKind[] = [
  'string',
  'secret',
  'boolean',
  'number',
  'enum',
  'string-list',
  'record',
  'object',
];

// 【補足】1 つのフィールド記述子が通信形式に収まっているかを再帰的に検証するヘルパー。
// - 種別ごとに許されるキーだけを持つこと（未知のキーがあれば SDK 側の型にない値が漏れている）
// - object 型は必須にできず、子プロパティ（properties）も再帰的に検証。入れ子では secret を禁止
// - envResolvable / multiline はトップレベルの string / secret だけ、min/max 系は number だけに許す
// nested は object の子プロパティとして呼ばれたかどうかのフラグ。
function assertDescriptorWireShape(
  descriptor: ChannelConfigFieldDescriptor,
  nested = false,
): void {
  expect(typeof descriptor.key).toBe('string');
  expect(typeof descriptor.label).toBe('string');
  expect(FIELD_KINDS).toContain(descriptor.kind);
  if (nested) {
    expect(descriptor.kind).not.toBe('secret');
  }
  const allowedKeys = new Set([
    'key',
    'label',
    'kind',
    'required',
    'options',
    'default',
    'description',
  ]);
  if (descriptor.kind === 'object') {
    allowedKeys.add('properties');
    expect(descriptor.required ?? false).toBe(false);
    for (const property of descriptor.properties ?? []) {
      assertDescriptorWireShape(property, true);
    }
  } else {
    if (
      !nested &&
      (descriptor.kind === 'string' || descriptor.kind === 'secret')
    ) {
      allowedKeys.add('envResolvable');
      allowedKeys.add('multiline');
    }
    if (descriptor.kind === 'number') {
      allowedKeys.add('exclusiveMinimum');
      allowedKeys.add('minimum');
      allowedKeys.add('maximum');
    }
    expect((descriptor as { properties?: unknown }).properties).toBeUndefined();
    if (descriptor.kind !== 'number') {
      expect(
        (descriptor as { exclusiveMinimum?: unknown }).exclusiveMinimum,
      ).toBeUndefined();
      expect((descriptor as { minimum?: unknown }).minimum).toBeUndefined();
      expect((descriptor as { maximum?: unknown }).maximum).toBeUndefined();
    }
  }
  for (const key of Object.keys(descriptor)) {
    expect(allowedKeys).toContain(key);
  }
}

describe('channel descriptor SDK mirror', () => {
  // 【補足】型が一致しなければ `const x: FieldKindsMatch = true` 自体がコンパイルエラー（false に true を代入）になる。
  // 実行時の expect は形式的なもので、本当の検証は typecheck 時に行われる。
  it('keeps the SDK descriptor types assignable to the channel-base contract', () => {
    const fieldKindsMatch: FieldKindsMatch = true;
    const fieldDescriptorsMatch: FieldDescriptorsMatch = true;
    const nestedFieldDescriptorsMatch: NestedFieldDescriptorsMatch = true;
    const catalogEnvelopesMatch: CatalogEnvelopesMatch = true;

    expect(
      fieldKindsMatch &&
        fieldDescriptorsMatch &&
        nestedFieldDescriptorsMatch &&
        catalogEnvelopesMatch,
    ).toBe(true);
  });

  // 【補足】組み込みチャネルを実際に読み込み、manageable（Web UI から管理可能）なものの記述子を検証する。
  // DingTalk が object 型（入れ子プロパティを持つ）フィールドを持つことも確認し、再帰検証の経路が
  // 実データで少なくとも 1 回は通ることを保証している。
  it('keeps built-in descriptor values within the daemon wire contract', async () => {
    const catalog = await supportedChannelCatalog();
    const manageable = catalog.filter((entry) => entry.manageable);
    expect(manageable).not.toHaveLength(0);
    const dingtalk = catalog.find((entry) => entry.type === 'dingtalk');
    expect(
      dingtalk?.fields.some(
        (field) =>
          field.kind === 'object' &&
          field.properties !== undefined &&
          field.properties.length > 0,
      ),
    ).toBe(true);
    for (const entry of manageable) {
      expect(Object.keys(entry)).toEqual(
        expect.arrayContaining(['type', 'displayName', 'manageable', 'fields']),
      );
      expect(
        Object.keys(entry).every((key) =>
          [
            'type',
            'displayName',
            'manageable',
            'supportsQrLogin',
            'fields',
            'outboundOnly',
            'defaultDeliveryTarget',
          ].includes(key),
        ),
      ).toBe(true);
      if (entry.outboundOnly !== undefined) {
        expect(typeof entry.outboundOnly).toBe('boolean');
      }
      if (entry.defaultDeliveryTarget !== undefined) {
        expect(['user', 'chat']).toContain(entry.defaultDeliveryTarget.type);
        expect(entry.defaultDeliveryTarget.id.trim()).not.toBe('');
        expect(Object.keys(entry.defaultDeliveryTarget)).toEqual(
          expect.arrayContaining(['type', 'id']),
        );
        expect(
          Object.keys(entry.defaultDeliveryTarget).every((key) =>
            ['type', 'id', 'label'].includes(key),
          ),
        ).toBe(true);
      }
      // 【補足】エントリ自体のキーと配信先の形を確認した後、各フィールド記述子を再帰的に検証する。
      for (const field of entry.fields) {
        assertDescriptorWireShape(field);
      }
    }
  });
});
