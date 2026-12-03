/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-tool-publication.ts（ツール公開プロトコル managed-tool-publication/1 の
// パーサー・ダイジェスト・ペイロード検証）を、共有契約フィクスチャ contracts/managed-tool-publication-v1.fixtures.json と
// JSON Schema contracts/managed-tool-publication-v1.schema.json で検証する。Java 側では ToolPublicationContractTest.java が
// 同じフィクスチャを使う。TS のパーサー・JSON Schema（Ajv で検証）・Java 実装の 3 者が同じ受理/拒否判定と
// 同じダイジェスト値を出すことを保証し、ペイロード（実行するコマンド）がバインディングと食い違うことを防ぐ。
import fs from 'node:fs';
import { createHash } from 'node:crypto';
// eslint-disable-next-line import/no-internal-modules
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  assertToolPublicationPayload,
  createToolPublicationToken,
  parseToolPublicationBinding,
  parseToolPublicationBytes,
  parseToolPublicationGrant,
  parseToolPublicationRequest,
  toolPublicationBindingDigest,
  toolPublicationManifestIdentity,
} from './managed-tool-publication.js';

// 【補足】フィクスチャの主な内容: cases（binding/request/grant ごとの値と、パーサー判定 valid・スキーマ判定 schemaValid）、
// referenceSizeCases（参照サイズの境界値）、digestVectors（Unicode・キー順・整数表現が異なる入力のダイジェスト）、
// payloadVectors / payloadCases（ペイロードとその requestDigest・argsDigest）、tokenVector（トークンのハッシュ例）。
const fixtures = JSON.parse(
  fs.readFileSync(
    new URL(
      './contracts/managed-tool-publication-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  payloadJson: string;
  payloadCases: Array<{
    id: string;
    payloadJson: string;
    requestDigest: string;
    argsDigest: string;
  }>;
  payloadVectors: Array<{
    id: string;
    valid: boolean;
    payloadJson: string;
    requestDigest: string;
    argsDigest: string;
  }>;
  digestVectors: Array<{ id: string; binding: unknown; digest: string }>;
  tokenVector: { token: string; hash: string };
  bindingDigest: string;
  referenceSizeCases: Array<{
    field: 'argsRef' | 'checkpointRef';
    byteLength: number;
    valid: boolean;
  }>;
  cases: Array<{
    id: string;
    kind: 'binding' | 'request' | 'grant';
    value: unknown;
    valid: boolean;
    schemaValid: boolean;
  }>;
};
const schema = JSON.parse(
  fs.readFileSync(
    new URL(
      './contracts/managed-tool-publication-v1.schema.json',
      import.meta.url,
    ),
    'utf8',
  ),
);
// 【補足】ケースの kind（'binding' | 'request' | 'grant'）から対応するパーサーを引くディスパッチ表。
const parsers = {
  binding: parseToolPublicationBinding,
  request: parseToolPublicationRequest,
  grant: parseToolPublicationGrant,
};

// 【補足】各テストの検証内容:
// - cases の各ケース: JSON Schema（Ajv 2020-12、strict モード）の判定が schemaValid と、TS パーサーの判定が valid と一致すること。
//   スキーマとパーサーで判定が異なりうる（パーサーの方が厳しい）ケースも両方の期待値で固定する。
// - 'bounds $field ...': argsRef / checkpointRef の byteLength 上限の境界でスキーマとパーサーが同じ判定をすること。
// - 'matches independent ... digest vectors': 正規化 JSON によるバインディングダイジェストが独立計算値と一致すること。
// - 'publication payload families' / 'admits H3 ...' / 'rejects out-of-shape H3 ...': ツールごとのペイロード形状
//   （シェル・バックグラウンドシェル・モニター）の受理/拒否。ダイジェストは正しいので、拒否は形状検証によるものと分かる。
// - 'keeps original Runtime identity ...': モデル側の呼び出し ID / リクエストダイジェストと、ランタイム側の callId /
//   argsDigest が別物として扱われ、ペイロードは 1 バイトでも違えば（先頭空白でも）拒否されること。
// - 'rejects invalid UTF-8, ...': 不正 UTF-8・重複キー・64KiB 超の本体を拒否すること。
// - 'returns a detached snapshot ...': パース結果が入力から切り離されたコピーであり、トークンが 256bit の毎回異なる乱数であること。
describe('managed-tool-publication/1', () => {
  const ajv = new Ajv2020({ strict: true });
  ajv.addSchema(schema, 'publication');
  // 【補足】for ループで it を動的に登録している（describe の本体はテスト収集時に同期実行されるため可能）。
  // `publication#/$defs/<kind>` はスキーマ内のサブスキーマを JSON Pointer で参照する。
  for (const example of fixtures.cases) {
    it(`${example.id}`, () => {
      const validate = ajv.getSchema(`publication#/$defs/${example.kind}`)!;
      expect(validate(example.value)).toBe(example.schemaValid);
      const parse = () => parsers[example.kind](example.value);
      if (example.valid) expect(parse).not.toThrow();
      else expect(parse).toThrow();
    });
  }

  it.each(fixtures.referenceSizeCases)(
    'bounds $field at $byteLength bytes',
    ({ field, byteLength, valid }) => {
      const binding = parseToolPublicationBinding(fixtures.cases[0].value);
      const value = {
        ...binding,
        [field]: { ...binding[field], byteLength },
      };
      expect(ajv.getSchema('publication#/$defs/binding')!(value)).toBe(valid);
      const parse = () => parseToolPublicationBinding(value);
      if (valid) expect(parse).not.toThrow();
      else expect(parse).toThrow();
    },
  );

  it('matches independent Unicode, key-order and integer digest vectors', () => {
    for (const vector of fixtures.digestVectors) {
      expect(
        toolPublicationBindingDigest(
          parseToolPublicationBinding(vector.binding),
        ),
      ).toBe(vector.digest);
    }
    expect(
      createHash('sha256').update(fixtures.tokenVector.token).digest('hex'),
    ).toBe(fixtures.tokenVector.hash);
  });

  describe('publication payload families', () => {
    const binding = parseToolPublicationBinding(fixtures.cases[0].value);
    for (const vector of fixtures.payloadVectors) {
      it(`${vector.id}`, () => {
        const bound = {
          ...binding,
          requestDigest: vector.requestDigest,
          reference: { ...binding.reference, argsDigest: vector.argsDigest },
        };
        const check = () =>
          assertToolPublicationPayload(bound, vector.payloadJson);
        if (vector.valid) expect(check).not.toThrow();
        else expect(check).toThrow();
      });
    }
  });

  it('keeps original Runtime identity and both digests separate from model pairing', () => {
    const binding = parseToolPublicationBinding(fixtures.cases[0].value);
    expect(binding.modelCallId).not.toBe(binding.reference.callId);
    expect(binding.requestDigest).not.toBe(binding.reference.argsDigest);
    expect(toolPublicationBindingDigest(binding)).toBe(fixtures.bindingDigest);
    expect(toolPublicationManifestIdentity(binding)).toMatchObject({
      callId: binding.reference.callId,
      invocationDigest: binding.reference.argsDigest,
      sessionId: binding.sessionKey.sessionId,
    });
    expect(() =>
      assertToolPublicationPayload(binding, fixtures.payloadJson),
    ).not.toThrow();
    // 【補足】先頭に空白を足しただけでも requestDigest と一致しなくなり拒否される（バイト単位で照合するため）。
    // ダイジェストを合わせ直せば受理される。逆に timeout: 0 のような形状違反は、ダイジェストが正しくても拒否される。
    const spaced = ` ${fixtures.payloadJson}`;
    expect(() => assertToolPublicationPayload(binding, spaced)).toThrow();
    const changed = {
      ...binding,
      requestDigest: `sha256:${createHash('sha256').update(spaced).digest('hex')}`,
    };
    expect(() => assertToolPublicationPayload(changed, spaced)).not.toThrow();
    const invalidInput = { command: 'printf hi', timeout: 0 };
    const invalidPayload = JSON.stringify({
      toolName: 'run_shell_command',
      input: invalidInput,
    });
    expect(() =>
      assertToolPublicationPayload(
        {
          ...binding,
          requestDigest: `sha256:${createHash('sha256').update(invalidPayload).digest('hex')}`,
          reference: {
            ...binding.reference,
            argsDigest: `sha256:${createHash('sha256').update(JSON.stringify(invalidInput)).digest('hex')}`,
          },
        },
        invalidPayload,
      ),
    ).toThrow();
    expect(() =>
      assertToolPublicationPayload(
        {
          ...binding,
          reference: {
            ...binding.reference,
            argsDigest: `sha256:${'0'.repeat(64)}`,
          },
        },
        fixtures.payloadJson,
      ),
    ).toThrow();
  });

  it('admits H3 background Shell and Monitor payloads', () => {
    for (const vector of fixtures.payloadCases) {
      const binding = {
        ...parseToolPublicationBinding(fixtures.cases[0].value),
        requestDigest: vector.requestDigest,
        reference: {
          ...parseToolPublicationBinding(fixtures.cases[0].value).reference,
          argsDigest: vector.argsDigest,
        },
      };
      expect(() =>
        assertToolPublicationPayload(binding, vector.payloadJson),
      ).not.toThrow();
    }
  });

  it('rejects out-of-shape H3 payloads with correct digest pins', () => {
    const base = parseToolPublicationBinding(fixtures.cases[0].value);
    const rejected: Array<[string, string, string]> = [
      // unknown tool family
      // 未知のツール種別
      [
        '{"toolName":"write_file","input":{"command":"x"}}',
        'sha256:411f38324b9bf797e7ecf5976730ec141d9e12be2d19532c4ba516090e2e4b62',
        'sha256:cf35b664f0e85cbf24dfda38ea6991fa01d9d315e402baacd2c02f2e92d0947a',
      ],
      // background flag must be boolean
      // バックグラウンドフラグは真偽値でなければならない
      [
        '{"toolName":"run_shell_command","input":{"command":"x","is_background":"yes"}}',
        'sha256:602898b4332eb8b28dda69a40d2b3624b9d07f6593b749f1afca9c693ce51894',
        'sha256:0d22e860fb36fbd030c30ca0caebad9443183694f0e1412d2b11caf550b8571a',
      ],
      // unknown shell input field
      // シェル入力の未知フィールド
      [
        '{"toolName":"run_shell_command","input":{"command":"x","shell":"bash"}}',
        'sha256:16125fd18f6212ddd9f0ed835e7929fa1dbc285caa632b3c34587d6cce2a6f7c',
        'sha256:5162d0ee563de930a07dfff0db15a2166cab390b7e8d45abee7248c939270e23',
      ],
      // monitor bounds come from the turn's admission clamps
      // モニターの上下限は、ターン受付時の制限値（clamp）に由来する
      // 【補足】max_events は 1〜10000、idle_timeout_ms は 600000 以下でなければならない。
      [
        '{"toolName":"monitor","input":{"command":"x","max_events":0}}',
        'sha256:ea611ecaec0e65dc3449c8645d53242aafc21e7448527d524dcc86a1d7cf917c',
        'sha256:8a87c588c0954e5046351b49417b4fa6de1ebd57de491a8fa211dd6e3e8c90dc',
      ],
      [
        '{"toolName":"monitor","input":{"command":"x","max_events":10001}}',
        'sha256:a3f1f57ac064649e969f919c14e946d7c955a9d4b6a2a4597222cad1a0994ed7',
        'sha256:0d6eb0575da8c48def8e0fbaf23f2223b748512b45468a10d7daa763669700cf',
      ],
      [
        '{"toolName":"monitor","input":{"command":"x","idle_timeout_ms":600001}}',
        'sha256:8e42f98c8b03da607acd129b9a80181b250531d42db85100688f01d3491e260f',
        'sha256:2b13f3ea4fc3d2e07a02dfc1937306298812f7c8700b5e0d7a9106d911bcac0b',
      ],
    ];
    for (const [payloadJson, requestDigest, argsDigest] of rejected) {
      expect(() =>
        assertToolPublicationPayload(
          {
            ...base,
            requestDigest,
            reference: { ...base.reference, argsDigest },
          },
          payloadJson,
        ),
      ).toThrow();
    }
  });

  it('rejects invalid UTF-8, duplicate fields and oversized wire bodies', () => {
    expect(() =>
      parseToolPublicationBytes('binding', Buffer.from([0xff])),
    ).toThrow();
    expect(() =>
      parseToolPublicationBytes(
        'binding',
        Buffer.from('{"publication":1,"publication":2}'),
      ),
    ).toThrow();
    expect(() =>
      parseToolPublicationBytes('binding', Buffer.alloc(65537, 32)),
    ).toThrow();
    const input = fixtures.cases[0].value;
    expect(
      parseToolPublicationBytes('binding', Buffer.from(JSON.stringify(input))),
    ).toEqual(parseToolPublicationBinding(input));
  });

  it('returns a detached snapshot and generates a separate 256-bit secret', () => {
    // 【補足】入力を書き換えてもパース結果が変わらないこと（防御的コピー）を確認する。
    const input = structuredClone(fixtures.cases[0].value) as {
      reference: { callId: string };
    };
    const parsed = parseToolPublicationBinding(input);
    input.reference.callId = 'changed';
    expect(parsed.reference.callId).toBe('runtime-call-uuid');
    const first = createToolPublicationToken();
    expect(Buffer.from(first, 'base64url')).toHaveLength(32);
    expect(first).not.toBe(createToolPublicationToken());
  });
});
