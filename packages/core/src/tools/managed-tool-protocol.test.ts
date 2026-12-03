/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-tool-protocol.ts の単体テスト。
// Managed Runtime では、ツールの実行を別プロセス（ワーカー）で行い、親プロセス（Harness / Gateway）との間で
// ツール呼び出しのデータを JSON でやり取りする。managed-tool-protocol.ts はその「プロトコル層」で、
//   - 外部から届いた unknown 値を厳格に検証して型付きの値に変換する parse 系関数（不正なら ManagedToolProtocolError）
//   - キーをソートした正規化 JSON の SHA-256 ダイジェスト（managedToolDigest）
//   - 確認ダイアログ情報をプロセス間で送れる純粋データに変換する serializeManagedToolConfirmation
// を提供する。プロセス境界を越えるデータは信用できないため、本テストは「余計なキー・型違い・サイズ超過・
// 危険な値（getter / toJSON / 循環参照）を確実に拒否するか」を重点的に検証する。
// 主な利用元: managed-tool-runtime.ts、packages/cli/src/serve/managed-runtime-*.ts。
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { ToolCallConfirmationDetails } from './tools.js';
import {
  managedToolDigest,
  managedToolResponseParts,
  parseManagedToolContentModification,
  parseManagedToolMediaContext,
  ManagedToolProtocolError,
  parseManagedToolCallIdentity,
  parseManagedToolConfirmationPayload,
  parseManagedToolInvocationReference,
  serializeManagedToolConfirmation,
} from './managed-tool-protocol.js';

// 【補足】テストで共通に使う「呼び出しの身元（identity）」と「準備済み呼び出しへの参照（reference）」の正しい値。
// sessionId は UUID、capabilityDigest / argsDigest は SHA-256 の 16 進 64 文字の形式。
const identity = {
  sessionId: '01a05708-a79d-4a02-8b79-02c4120eb054',
  promptId: 'prompt-1',
  callId: 'call-1',
  capabilityDigest: 'a'.repeat(64),
  policyRevision: 'policy-1',
};
const reference = {
  ...identity,
  invocationId: 'invocation-1',
  argsDigest: 'b'.repeat(64),
};

// 【補足】入力モダリティ（モデルが画像・PDF・音声・動画を受け付けるか）の情報の検証。
describe('managed media context', () => {
  // 【補足】正しい入力は同じ内容のコピーとして返す。元オブジェクトを書き換えても結果に影響しない（防御的コピー）ことも確認する。
  it('copies only explicit resolved input capabilities', () => {
    const input = {
      inputModalities: { image: true, pdf: false, audio: true, video: false },
    };
    const parsed = parseManagedToolMediaContext(input);
    expect(parsed).toEqual(input);
    input.inputModalities.image = false;
    expect(parsed.inputModalities.image).toBe(true);
    expect(parseManagedToolMediaContext({ inputModalities: {} })).toEqual({
      inputModalities: {},
    });
  });

  // 【補足】不正な型（文字列 'true' や数値）、undefined、未知のモダリティ（text）、余計なキー（model / prompt / apiKey）を拒否する。
  // 余計なキーを許すと、ワーカーに想定外の情報（認証情報など）を紛れ込ませる経路になり得るため。`%#` はテストケースの番号に置き換わる。
  it.each([
    undefined,
    null,
    [],
    {},
    { inputModalities: null },
    { inputModalities: [] },
    { inputModalities: { image: 'true' } },
    { inputModalities: { pdf: 1 } },
    { inputModalities: { image: undefined } },
    { inputModalities: { text: true } },
    { inputModalities: {}, model: 'worker-model' },
    { inputModalities: {}, prompt: 'worker-prompt' },
    { inputModalities: {}, apiKey: 'credential' },
  ])('rejects malformed or expanded context %#', (input) => {
    expect(() => parseManagedToolMediaContext(input)).toThrow(
      ManagedToolProtocolError,
    );
  });
});

// 【補足】ワーカーの応答パーツをモデル用の Part に変換する処理の検証。
// ワーカーはテキストパーツに `type: 'text'` を付けて送るので、それを取り除いてモデルに渡す。それ以外のパーツはそのまま通す。
describe('managed tool response parts', () => {
  it('strips the worker text marker and passes other parts through', () => {
    expect(
      managedToolResponseParts([
        { type: 'text', text: 'the answer' },
        { functionCall: { name: 'read_file' } },
        'a bare string part',
      ]),
    ).toEqual([
      { text: 'the answer' },
      { functionCall: { name: 'read_file' } },
      'a bare string part',
    ]);
    // Only a part that is null or undefined throws; anything else is passed
    // to the model as-is.
    //
    // 日本語
    // 例外になるのは null か undefined のパーツだけで、それ以外は何でもそのままモデルに渡される。
    expect(() => managedToolResponseParts([null])).toThrow(TypeError);
    expect(() => managedToolResponseParts([undefined])).toThrow(TypeError);
  });
});

// 【補足】呼び出しの身元（identity）と準備済み呼び出しへの参照（reference）の検証。
describe('managed tool identities', () => {
  // 【補足】UUID は大文字でも小文字に正規化される。上限ちょうど（promptId/callId/invocationId は 128 文字、
  // policyRevision は 256 文字）の値は受け付ける。
  it('normalizes session UUIDs and preserves the complete invocation binding', () => {
    expect(
      parseManagedToolCallIdentity({
        ...identity,
        sessionId: identity.sessionId.toUpperCase(),
      }),
    ).toEqual(identity);
    expect(parseManagedToolInvocationReference(reference)).toEqual(reference);
    expect(
      parseManagedToolInvocationReference({
        ...reference,
        promptId: 'p'.repeat(128),
        callId: 'c'.repeat(128),
        policyRevision: 'r'.repeat(256),
        invocationId: 'i'.repeat(128),
      }),
    ).toMatchObject({ invocationId: 'i'.repeat(128) });
  });

  // 【補足】身元情報として不正なもの: UUID でない sessionId、空や上限超過の ID、NUL 文字を含む ID、
  // 大文字や桁数不足のダイジェスト、数値の policyRevision、余計なキー（extra）、さらに reference 自体
  // （invocationId 等の余計なキーを含むため、単独の身元としては拒否される）。
  it.each([
    null,
    [],
    {},
    { ...identity, sessionId: 'session-1' },
    { ...identity, sessionId: `${identity.sessionId}-agent-1` },
    { ...identity, promptId: '' },
    { ...identity, promptId: 'p'.repeat(129) },
    { ...identity, callId: 'c'.repeat(129) },
    { ...identity, callId: 'call\0suffix' },
    { ...identity, capabilityDigest: 'A'.repeat(64) },
    { ...identity, capabilityDigest: 'a'.repeat(63) },
    { ...identity, policyRevision: 1 },
    { ...identity, policyRevision: 'r'.repeat(257) },
    { ...identity, extra: true },
    reference,
  ])('rejects invalid or extended standalone identity %#', (value) => {
    expect(() => parseManagedToolCallIdentity(value)).toThrow(
      ManagedToolProtocolError,
    );
  });

  // 【補足】参照として不正なもの: invocationId 等が欠けた身元のみ、空や上限超過の invocationId、
  // ダイジェスト形式でない argsDigest、余計なキー（params）。
  it.each([
    identity,
    { ...reference, invocationId: '' },
    { ...reference, invocationId: 'i'.repeat(129) },
    { ...reference, argsDigest: 'not-a-digest' },
    { ...reference, params: {} },
  ])('rejects incomplete or extended references %#', (value) => {
    expect(() => parseManagedToolInvocationReference(value)).toThrow(
      ManagedToolProtocolError,
    );
  });
});

// 【補足】正規化 JSON のダイジェスト（managedToolDigest）の検証。準備時と実行時で引数が同じかを照合するために使うので、
// 「意味が同じなら同じハッシュ、違えば違うハッシュ」かつ「JSON で正確に表せない値は拒否」が求められる。
describe('managed tool JSON digests', () => {
  // 【補足】キーの記述順に関係なく、ソート済みキーの正規化 JSON から同じハッシュになる（数値キーも文字列として辞書順）。
  // 配列の順序や値の型（1 と '1'）の違いはハッシュの違いとして現れる。
  it('hashes canonical JSON with sorted nested and numeric object keys', () => {
    const expected = createHash('sha256')
      .update('{"10":"ten","2":"two","a":{"x":[true,null,1],"z":2}}')
      .digest('hex');
    expect(
      managedToolDigest({
        a: { z: 2, x: [true, null, 1] },
        2: 'two',
        10: 'ten',
      }),
    ).toBe(expected);
    expect(
      managedToolDigest({
        10: 'ten',
        a: { x: [true, null, 1], z: 2 },
        2: 'two',
      }),
    ).toBe(expected);
    expect(managedToolDigest([1, 2])).not.toBe(managedToolDigest([2, 1]));
    expect(managedToolDigest({ a: 1 })).not.toBe(managedToolDigest({ a: '1' }));
  });

  // 【補足】同じオブジェクトを複数箇所から参照していても（循環でなければ）許可される。プロトタイプを持たないオブジェクト
  // （Object.create(null)）も通常のオブジェクトと同じに扱う。JSON.parse で作った `__proto__` キーは普通のキーとして扱われ、
  // 空オブジェクトとは別のハッシュになる（プロトタイプ汚染の取り違えをしない）。
  it('allows shared JSON subtrees and null-prototype records', () => {
    const shared = { value: 1 };
    expect(managedToolDigest([shared, shared])).toBe(
      managedToolDigest([{ value: 1 }, { value: 1 }]),
    );
    expect(managedToolDigest(Object.assign(Object.create(null), shared))).toBe(
      managedToolDigest(shared),
    );
    expect(managedToolDigest(JSON.parse('{"__proto__":{"x":1}}'))).not.toBe(
      managedToolDigest({}),
    );
  });

  // 【補足】JSON.stringify なら黙って省略・変換してしまう値（undefined、関数、Symbol、BigInt、NaN/Infinity、
  // 疎な配列、Date、Map、Symbol キー、列挙不可プロパティ、余計なプロパティ付き配列）は、
  // 「同じハッシュなのに実際の値が違う」状態を避けるため、すべて拒否する。
  it.each([
    undefined,
    () => {},
    Symbol('value'),
    1n,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    { missing: undefined },
    [undefined],
    new Array(1),
    new Date(0),
    new Map(),
    { [Symbol('hidden')]: 1 },
    Object.defineProperty({}, 'hidden', { value: 1 }),
    Object.assign([], { extra: 1 }),
  ])('rejects values that JSON would omit or coerce %#', (value) => {
    expect(() => managedToolDigest(value)).toThrow(ManagedToolProtocolError);
  });

  // 【補足】getter（アクセサ）や toJSON メソッドを持つオブジェクト、循環参照は拒否する。しかも getter / toJSON を
  // 一度も呼ばずに拒否する（呼ぶと任意コードの実行や副作用、値のすり替えが起こり得るため）。
  it('rejects accessors, toJSON methods and cycles without invoking them', () => {
    const getter = vi.fn(() => 'secret');
    const toJSON = vi.fn(() => ({}));
    expect(() =>
      managedToolDigest(
        Object.defineProperty({}, 'value', { get: getter, enumerable: true }),
      ),
    ).toThrow(ManagedToolProtocolError);
    expect(() => managedToolDigest({ toJSON })).toThrow(
      ManagedToolProtocolError,
    );
    expect(getter).not.toHaveBeenCalled();
    expect(toJSON).not.toHaveBeenCalled();
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    expect(() => managedToolDigest(cycle)).toThrow(ManagedToolProtocolError);
  });

  // 【補足】サイズ・深さの上限の検証:
  //   - 第 2 引数は UTF-8 バイト数の上限。'é' は JSON で `"é"` = 4 バイトなので上限 4 は可、3 は不可。
  //     '\n' はエスケープされて `"\n"` = 4 バイトになるので上限 3 は不可。
  //   - 既定の上限は 256 KiB で、第 2 引数で明示すれば（例: 1 MiB）広げられる。上限値自体は正の整数（有限）でなければならない。
  //   - 入れ子は 64 段までは可、65 段で拒否。
  it('bounds canonical UTF-8 bytes, escaping, nesting and explicit limits', () => {
    expect(managedToolDigest('é', 4)).toMatch(/^[a-f0-9]{64}$/);
    expect(() => managedToolDigest('é', 3)).toThrow(ManagedToolProtocolError);
    expect(() => managedToolDigest('\n', 3)).toThrow(ManagedToolProtocolError);
    expect(() => managedToolDigest('x'.repeat(256 * 1024))).toThrow(
      ManagedToolProtocolError,
    );
    expect(managedToolDigest('x'.repeat(256 * 1024), 1024 * 1024)).toMatch(
      /^[a-f0-9]{64}$/,
    );
    for (const limit of [0, -1, 1.5, Infinity]) {
      expect(() => managedToolDigest({}, limit)).toThrow(
        ManagedToolProtocolError,
      );
    }
    let nested: unknown = null;
    for (let depth = 0; depth < 64; depth++) nested = [nested];
    expect(managedToolDigest(nested)).toMatch(/^[a-f0-9]{64}$/);
    expect(() => managedToolDigest([nested])).toThrow(ManagedToolProtocolError);
  });
});

// 【補足】確認ダイアログ情報（ToolCallConfirmationDetails）を、プロセス間で送れるデータ（DTO: Data Transfer Object）へ変換する処理の検証。
describe('managed tool confirmation DTOs', () => {
  const onConfirm = vi.fn(async () => {});
  // 【補足】確認情報には通常の要求予算（256 KiB）より大きい内容（150 KiB の差分前後の本文 = 合計 300 KiB 超）を許すが、
  // 全体で 8 MiB 近くの上限を超えたら 'size limit' で拒否する。
  it('allows a bounded confirmation larger than the request budget', () => {
    const content = 'x'.repeat(150 * 1024);
    const details: ToolCallConfirmationDetails = {
      type: 'edit',
      title: 'Edit',
      fileName: 'a.txt',
      filePath: '/workspace/a.txt',
      fileDiff: '-a\n+b',
      originalContent: content,
      newContent: content + 'b',
      onConfirm,
    };
    expect(serializeManagedToolConfirmation(details)).toMatchObject({
      originalContent: content,
      newContent: content + 'b',
    });
    expect(() => managedToolDigest({ content })).not.toThrow();
    expect(() => managedToolDigest({ old: content, new: content })).toThrow();
    expect(() =>
      serializeManagedToolConfirmation({
        ...details,
        originalContent: 'x'.repeat(8 * 1024 * 1024),
      }),
    ).toThrow('size limit');
  });

  // 【補足】種類（edit / exec / mcp / info）ごとの、送ってよいフィールドを網羅したサンプル。
  const details: ToolCallConfirmationDetails[] = [
    {
      type: 'edit',
      title: 'Edit',
      onConfirm,
      hideAlwaysAllow: false,
      fileName: 'file.ts',
      filePath: '/workspace/file.ts',
      fileDiff: '-old\n+new',
      originalContent: null,
      newContent: 'new',
      isModifying: true,
      hideModify: true,
      skipIdeDiff: true,
      warnings: ['warning'],
      autoModeFallback: {
        reason: 'classifier_unavailable',
        message: 'Unavailable',
      },
    },
    {
      type: 'exec',
      title: 'Run',
      onConfirm,
      command: 'echo ok',
      rootCommand: 'echo',
      permissionRules: ['Shell(echo *)'],
      warnings: [],
    },
    {
      type: 'mcp',
      title: 'MCP',
      onConfirm,
      serverName: 'server',
      toolName: 'tool',
      toolDisplayName: 'Tool',
      permissionRules: ['mcp__server__tool'],
    },
    {
      type: 'info',
      title: 'Info',
      onConfirm,
      prompt: 'Continue?',
      renderPromptAsPlainText: true,
      urls: ['https://example.com'],
      permissionRules: [],
    },
  ];

  // 【補足】各種類のフィールドを漏れなく保持しつつ、関数（onConfirm コールバック）と未知の拡張フィールド（secret）は除外する。
  // 直列化の過程で onConfirm を呼び出さないことも確認する。`$type` はテスト名で各ケースの type に置き換わる。
  it.each(details)(
    'preserves $type fields and excludes callbacks and extensions',
    (detail) => {
      const { onConfirm: _callback, ...expected } = detail;
      const extended = { ...detail, secret: 'do not serialize' };
      expect(serializeManagedToolConfirmation(extended)).toEqual(expected);
      expect(onConfirm).not.toHaveBeenCalled();
    },
  );

  // 【補足】入れ子のメタデータ（autoModeFallback、warnings）は元オブジェクトと別のコピーになり、
  // AUTO モード用メタデータ内の未知フィールドも除去される。
  it('clones nested metadata and strips unknown fields within AUTO metadata', () => {
    const detail = details[0];
    const wire = serializeManagedToolConfirmation({
      ...detail,
      autoModeFallback: Object.assign(
        { reason: 'classifier_unavailable' as const, message: 'Unavailable' },
        { secret: 'do not serialize' },
      ),
    });
    expect(wire.autoModeFallback).toEqual({
      reason: 'classifier_unavailable',
      message: 'Unavailable',
    });
    expect(wire.autoModeFallback).not.toBe(detail.autoModeFallback);
    if (wire.type === 'edit' && detail.type === 'edit') {
      expect(wire.warnings).not.toBe(detail.warnings);
    }
  });

  // 【補足】plan（計画承認）と ask_user_question（ユーザーへの質問）は Gateway 側で扱う確認なので、ワーカー経由では送れない。
  it.each<ToolCallConfirmationDetails>([
    { type: 'plan', title: 'Plan', plan: 'plan', onConfirm },
    { type: 'ask_user_question', title: 'Question', questions: [], onConfirm },
  ])('rejects Gateway-only $type confirmations', (detail) => {
    expect(() => serializeManagedToolConfirmation(detail)).toThrow(
      ManagedToolProtocolError,
    );
  });
});

// 【補足】利用者が確認ダイアログで返した応答（ペイロード）の検証。
describe('managed tool confirmation payloads', () => {
  // 【補足】既知のフィールドはすべて保持し、入れ子のオブジェクトは別のコピーにする。undefined はそのまま undefined、空オブジェクトも可。
  it('preserves and clones all existing payload fields', () => {
    const payload = {
      newContent: '',
      cancelMessage: 'cancel',
      permissionRules: ['Edit(*)'],
      answers: { question: 'answer' },
      updatedInput: { nested: [true, null, 1] },
    };
    const parsed = parseManagedToolConfirmationPayload(payload);
    expect(parsed).toEqual(payload);
    expect(parsed?.updatedInput).not.toBe(payload.updatedInput);
    expect(parsed?.answers).not.toBe(payload.answers);
    expect(parseManagedToolConfirmationPayload(undefined)).toBeUndefined();
    expect(parseManagedToolConfirmationPayload({})).toEqual({});
  });

  // 【補足】型違い、余計なキー、上限（256 KiB）を超える内容は拒否する。
  it.each([
    null,
    [],
    'payload',
    { newContent: 1 },
    { cancelMessage: null },
    { permissionRules: 'rule' },
    { permissionRules: [1] },
    { answers: [] },
    { answers: { q: false } },
    { updatedInput: [] },
    { updatedInput: { value: undefined } },
    { unknown: true },
    { newContent: 'x'.repeat(256 * 1024) },
  ])('rejects malformed, extended or oversized payload %#', (value) => {
    expect(() => parseManagedToolConfirmationPayload(value)).toThrow(
      ManagedToolProtocolError,
    );
  });
});

// 【補足】ノートブック編集などで利用者が内容を修正した場合のメタデータ（元の呼び出しへの参照＋修正後の内容）の検証。
describe('managed notebook modification metadata', () => {
  // 【補足】参照は完全にコピーされ（入力を後で書き換えても影響しない）、空文字の内容も受け付ける
  // （内容の妥当性はツール本体の検証（native validation）に任せるため）。
  it('copies the full reference and accepts empty content for native validation', () => {
    const input = { source: { ...reference }, newContent: '' };
    const parsed = parseManagedToolContentModification(input);
    input.source.callId = 'mutated';
    expect(parsed).toEqual({ source: reference, newContent: '' });
  });
  // 【補足】newContent の欠落や null、余計なキー（approved）、不正な参照、サイズ超過を拒否する。
  it.each([
    {},
    { source: reference },
    { source: reference, newContent: null },
    { source: reference, newContent: '{}', approved: true },
    { source: { ...reference, argsDigest: 'wrong' }, newContent: '{}' },
    { source: reference, newContent: 'x'.repeat(256 * 1024) },
  ])('rejects malformed or oversized metadata %#', (input) => {
    expect(() => parseManagedToolContentModification(input)).toThrow(
      ManagedToolProtocolError,
    );
  });
});
