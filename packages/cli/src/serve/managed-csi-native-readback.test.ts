/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
// 【補足】このファイルの役割: managed-csi-native-readback.ts（CSI ファイルワーカーがブローカーに保存された
// 正本状態を読み戻すときの要求/応答の厳格検証）の単体テスト。
// テストデータは contracts/managed-csi-native-readback-v1.fixtures.json の共有フィクスチャ（契約データ）で、
// 【推測】ブローカー側（別言語の実装）とも同じ JSON を使い、両者の検証ルールが一致していることを保証する。
// フィクスチャの主な中身:
// - valid: 正常な要求/応答の組（bind / prepare / execute / execute-read-only）
// - invalid: 拒否されるべき応答、invalidJson: JSON 解析段階で拒否されるべき文字列
// - intentLocatorCases: grant.intent（意図の位置 revision/sequence）の受理/拒否ケース
// - checkpointSizeCases: grant のチェックポイント参照サイズの境界値
// 【補足】ESM ではトップレベルで同期読み込みが書けるので、import 文の間でフィクスチャを読み込んでいる
// （import 宣言は巻き上げられるため、実行順はこの位置に関係しない）。
const fixtures = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-csi-native-readback-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
);
import { parseManagedCsiFileJson } from './managed-csi-file-envelope.js';
import {
  CSI_NATIVE_REQUEST_LIMIT,
  CSI_NATIVE_RESPONSE_LIMIT,
  readCsiNativeRequest,
  readCsiNativeResponse,
} from './managed-csi-native-readback.js';

describe('private CSI native readback', () => {
  // 【補足】execute 応答の grant.checkpointRef.byteLength を境界値ごとに書き換え、上限内なら受理・
  // 上限超えなら拒否されることを検証（it.each はケースごとに別のテストを生成。`$byteLength` はテスト名への埋め込み）。
  // structuredClone はディープコピー。共有フィクスチャを書き換えて他のテストを汚さないために使う。
  const checkpointSizeCases: Array<{ byteLength: number; valid: boolean }> =
    fixtures.checkpointSizeCases;
  it.each(checkpointSizeCases)(
    'bounds the grant checkpoint at $byteLength bytes',
    ({ byteLength, valid }) => {
      const sample = fixtures.valid.find(
        (candidate: { name: string }) => candidate.name === 'execute',
      );
      const response = structuredClone(sample.response);
      response.evidence.grant.checkpointRef.byteLength = byteLength;
      const read = () =>
        readCsiNativeResponse(response, readCsiNativeRequest(sample.request));
      if (valid) expect(read()).toEqual(response);
      else expect(read).toThrow();
    },
  );

  // 【補足】prepare 要求の subject（参照するリソース）のサイズ上限が 64KiB（65536 バイト）ちょうどまでで、
  // 1 バイト超えると拒否されることを境界値で検証。
  it.each([65536, 65537])(
    'keeps an ordinary prepare reference bounded at %s bytes',
    (byteLength) => {
      const sample = fixtures.valid.find(
        (candidate: { name: string }) => candidate.name === 'prepare',
      );
      const request = structuredClone(sample.request);
      request.subject.byteLength = byteLength;
      if (byteLength === 65536) {
        expect(readCsiNativeRequest(request)).toEqual(request);
      } else {
        expect(() => readCsiNativeRequest(request)).toThrow();
      }
    },
  );

  // 【補足】正常フィクスチャごとにテストを動的生成する:
  // - 応答をバイト列にして厳格 JSON 解析 → 検証を通すと元と同じ値になる（不透明なバイト列もそのまま保持）。
  // - 要求・応答のトップレベルの各フィールドを 1 つずつ削除すると、必ず拒否される（必須項目の欠落検知）。
  for (const value of fixtures.valid) {
    it(`accepts the shared ${value.name} response and original opaque bytes`, () => {
      const request = readCsiNativeRequest(value.request);
      const parsed = parseManagedCsiFileJson(
        Buffer.from(JSON.stringify(value.response)),
        CSI_NATIVE_RESPONSE_LIMIT,
      );
      expect(readCsiNativeResponse(parsed, request)).toEqual(value.response);
    });
    for (const field of Object.keys(value.request)) {
      it(`refuses a missing ${value.name} request ${field}`, () => {
        const changed: Record<string, unknown> = structuredClone(value.request);
        delete changed[field];
        expect(() => readCsiNativeRequest(changed)).toThrow();
      });
    }
    for (const field of Object.keys(value.response)) {
      it(`refuses a missing ${value.name} response ${field}`, () => {
        const changed: Record<string, unknown> = structuredClone(
          value.response,
        );
        delete changed[field];
        expect(() =>
          readCsiNativeResponse(changed, readCsiNativeRequest(value.request)),
        ).toThrow();
      });
    }
  }
  // 【補足】共有フィクスチャの不正応答は、すべて拒否されることを検証。
  for (const value of fixtures.invalid) {
    it(`refuses shared ${value.name}`, () => {
      expect(() =>
        readCsiNativeResponse(
          value.response,
          readCsiNativeRequest(value.request),
        ),
      ).toThrow();
    });
  }
  // 【補足】execute 系の応答について、grant.intent（ツール実行の意図が記録された履歴上の位置
  // revision/sequence）の検証を行う。intent は認可（authorization）より前の位置でなければならず、
  // 0・負数・文字列・小数・安全な整数範囲外・真偽値・余分なキーなどは拒否される。
  // locator.authorization がある場合は head・evidence・grant の認可位置もそろえて書き換え、
  // 「認可位置との前後関係」だけを変えたケースを作っている。
  // さらに、旧形式のフィールド名 intentRef の拒否と、JSON 内の重複キー（revision が 2 回）の拒否も確認する。
  // 重複キーは JSON.parse だと後勝ちで黙って通ってしまうため、解析段階で弾く必要がある。
  for (const value of fixtures.valid.filter(
    (candidate: { name: string }) =>
      candidate.name === 'execute' || candidate.name === 'execute-read-only',
  )) {
    for (const locator of fixtures.intentLocatorCases) {
      it(`${value.name} ${locator.accepted ? 'accepts' : 'refuses'} ${locator.name}`, () => {
        const changed = structuredClone(value.response);
        changed.evidence.grant.intent = locator.intent;
        if (locator.authorization) {
          changed.head.revision = locator.authorization.revision;
          changed.head.sequence = locator.authorization.sequence;
          for (const target of [changed.evidence, changed.evidence.grant]) {
            target.authorizationRevision = locator.authorization.revision;
            target.authorizationSequence = locator.authorization.sequence;
          }
        }
        const read = () =>
          readCsiNativeResponse(changed, readCsiNativeRequest(value.request));
        if (locator.accepted) expect(read()).toEqual(changed);
        else expect(read).toThrow();
      });
    }
    it(`${value.name} refuses the legacy resource grant field`, () => {
      const changed = structuredClone(value.response);
      changed.evidence.grant.intentRef = fixtures.intentLocatorCases.find(
        (candidate: { name: string }) =>
          candidate.name === 'resource-shaped locator',
      ).intent;
      delete changed.evidence.grant.intent;
      expect(() =>
        readCsiNativeResponse(changed, readCsiNativeRequest(value.request)),
      ).toThrow();
    });
    it(`${value.name} refuses a duplicate locator key before validation`, () => {
      const bytes = Buffer.from(
        JSON.stringify(value.response).replace(
          '"intent":{"revision":7,',
          '"intent":{"revision":1,"revision":7,',
        ),
      );
      expect(() =>
        parseManagedCsiFileJson(bytes, CSI_NATIVE_RESPONSE_LIMIT),
      ).toThrow();
    });
  }
  // 【補足】読み取り専用 execute の入力リソース（base64 の JSON ラッパー）について、ラッパー内の
  // セッション ID の変更や余分なキー追加を行い、byteLength・digest・参照まで矛盾なく（coherent に）
  // 作り直しても拒否されることを検証。ダイジェストが合っているだけでは不十分で、内容自体も
  // 要求と一致しなければならない（他セッションの入力を流用させない）ことを示す。
  it.each(['harnessSessionId', 'runtimeSessionId', 'extra'])(
    'refuses a coherent read-only resource with changed wrapper %s',
    (field) => {
      const sample = fixtures.valid.find(
        (candidate: { name: string }) => candidate.name === 'execute-read-only',
      );
      const changed = structuredClone(sample.response);
      const reference = changed.evidence.executionReference;
      const resource = changed.evidence.resources.find(
        (candidate: { reference: { resourceId: string } }) =>
          candidate.reference.resourceId === reference.inputRef.resourceId,
      );
      const wrapper = JSON.parse(
        Buffer.from(resource.bytesBase64, 'base64').toString(),
      );
      wrapper[field] = '11111111-1111-4111-8111-111111111111';
      const bytes = Buffer.from(JSON.stringify(wrapper));
      resource.bytesBase64 = bytes.toString('base64');
      resource.reference.byteLength = bytes.length;
      resource.reference.digest = createHash('sha256')
        .update(bytes)
        .digest('hex');
      reference.inputRef = resource.reference;
      changed.evidence.grant.executionReference = structuredClone(reference);
      expect(() =>
        readCsiNativeResponse(changed, readCsiNativeRequest(sample.request)),
      ).toThrow();
    },
  );

  // 【補足】JSON 解析（parseManagedCsiFileJson）の段階での拒否を検証: 共有の不正 JSON（重複キー・
  // 非正規な数値表現など）、要求サイズ上限を 1 バイト超える入力、不正な UTF-8 バイト（0xff）。
  it('refuses duplicates, noncanonical counters and request overflow before decoding', () => {
    for (const value of fixtures.invalidJson)
      expect(() =>
        parseManagedCsiFileJson(Buffer.from(value), CSI_NATIVE_REQUEST_LIMIT),
      ).toThrow();
    expect(() =>
      parseManagedCsiFileJson(
        Buffer.from('{}'.padEnd(CSI_NATIVE_REQUEST_LIMIT + 1)),
        CSI_NATIVE_REQUEST_LIMIT,
      ),
    ).toThrow();
    expect(() =>
      parseManagedCsiFileJson(Buffer.from([0xff]), CSI_NATIVE_REQUEST_LIMIT),
    ).toThrow();
  });
});
