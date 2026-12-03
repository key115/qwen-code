/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MANAGED_CSI_ATTEST_PATH,
  MANAGED_CSI_ACK_PATH,
  MANAGED_CSI_WORKER_ACK_PROTOCOL,
  ManagedCsiAckRequestError,
  parseManagedCsiAckRequest,
  parseManagedCsiAckJson,
  parseManagedCsiAckResponse,
  type ManagedCsiAckRequest,
  type ManagedCsiAckResponse,
  MANAGED_CSI_PROTOCOL,
  parseManagedCsiBoot,
  createManagedCsiAttestationRequest,
  validateManagedCsiAttestationRequest,
  validateManagedCsiAttestationResponse,
  type ManagedCsiPodIdentity,
} from './managed-csi-envelope.js';
import { parseManagedContextBoot } from './managed-context-envelope.js';

// 【補足】このファイルの役割: managed-csi-envelope.ts（CSI ワーカーとコントロールプレーン間でやり取りする
// JSON 文書＝envelope の生成・厳格検証）の単体テスト。検証対象は大きく 3 つ:
//   1. boot v3 文書と attest（身元証明）リクエスト/レスポンス（managed-csi/1 プロトコル）
//   2. 元ワーカーへの ACK（ツール結果の配送確定通知）リクエスト/レスポンス
//   3. ACK 本文の生 JSON パーサー（数値表記・UTF-8・重複キー・サイズの厳格チェック）
// 期待値は contracts/*.fixtures.json に置かれた共有フィクスチャから読む。このフィクスチャは
// 【推測】コントロールプレーン側（別言語の実装）とも共有される「契約」で、TS 側の実装が
// 契約から外れていないことをここで固定する。

// 【補足】managed-csi/1 の契約フィクスチャ。JSON.parse の結果は unknown 相当なので、
// as { ... } で「このフィクスチャはこの形」と型を宣言している（実行時チェックはしない）。
// bootCases / requestCases / responseCases は「入力と valid（受理されるべきか）」の組の一覧。
const fixtures = JSON.parse(
  readFileSync(
    new URL('./contracts/managed-csi-v1.fixtures.json', import.meta.url),
    'utf8',
  ),
) as {
  managedCsi: string;
  attestPath: string;
  boot: unknown;
  bootCases: Array<{ id: string; boot: unknown; valid: boolean }>;
  attestationRequest: unknown;
  expectedPod: ManagedCsiPodIdentity;
  requestCases: Array<{ id: string; request: unknown; valid: boolean }>;
  responseCases: Array<{ id: string; response: unknown; valid: boolean }>;
};

describe('managed-csi/1 closed control envelope', () => {
  // 【補足】boot 文書が v3 であること、内包する context（boot v2）は managed-context の
  // パーサーでもそのまま読めること、逆に CSI の boot 全体は managed-context パーサーでは
  // 受理されないこと（2 つのプロトコルが混同されない）を確認する。
  // Object.isFrozen は解析結果が不変（freeze 済み）で、後から書き換えられないことの確認。
  it('pins its versioned route independently of managed-context/1', () => {
    expect(fixtures.managedCsi).toBe(MANAGED_CSI_PROTOCOL);
    expect(fixtures.attestPath).toBe(MANAGED_CSI_ATTEST_PATH);
    const boot = parseManagedCsiBoot(fixtures.boot);
    expect(boot.version).toBe(3);
    expect(parseManagedContextBoot(boot.context)).toEqual(boot.context);
    expect(() => parseManagedContextBoot(boot)).toThrow();
    expect(Object.isFrozen(boot.storage)).toBe(true);
    expect(Object.isFrozen(boot.context)).toBe(true);
  });

  // 【補足】フィクスチャの各ケースを 1 テストとして実行する。'$id' はケースオブジェクトの id
  // プロパティがテスト名になる vitest の記法。valid=true なら値がそのまま返ること、
  // false なら詳細を漏らさない固定メッセージで throw することを確認する。
  it.each(fixtures.bootCases)('$id', (fixture) => {
    if (fixture.valid) {
      expect(parseManagedCsiBoot(fixture.boot)).toEqual(fixture.boot);
    } else {
      expect(() => parseManagedCsiBoot(fixture.boot)).toThrow(
        'Managed CSI boot document is invalid.',
      );
    }
  });

  // 【補足】boot から作る attest リクエストが、フィクスチャと 1 バイト単位で同じ形になることの確認。
  // コントロールプレーンが期待する形からずれると身元証明が通らなくなるため、完全一致で固定する。
  it('creates the exact independent reservation request fixture', () => {
    expect(
      createManagedCsiAttestationRequest(parseManagedCsiBoot(fixtures.boot)),
    ).toEqual(fixtures.attestationRequest);
  });

  // 【補足】attest リクエストの検証（受け取ったリクエストが自分の boot と整合するか）。
  it.each(fixtures.requestCases)('$id', (fixture) => {
    const verify = () =>
      validateManagedCsiAttestationRequest(
        fixture.request,
        parseManagedCsiBoot(fixtures.boot),
      );
    if (fixture.valid) expect(verify).not.toThrow();
    else expect(verify).toThrow('Managed CSI attestation request is invalid.');
  });

  // 【補足】attest レスポンスの検証。boot に加え、期待する Pod の識別子（expectedPod）とも
  // 一致しないと拒否される。他の Pod 宛てのレスポンスを誤って受け入れないための確認。
  it.each(fixtures.responseCases)('$id', (fixture) => {
    const verify = () =>
      validateManagedCsiAttestationResponse(
        fixture.response,
        parseManagedCsiBoot(fixtures.boot),
        fixtures.expectedPod,
      );
    if (fixture.valid) expect(verify).not.toThrow();
    else expect(verify).toThrow('Managed CSI attestation response is invalid.');
  });
});

// 【補足】元ワーカー ACK（managed-csi-original-worker-ack/1）用の契約フィクスチャ。
// 正しいリクエストとレスポンスを 1 組ずつ持ち、テストではそれを少しずつ壊して拒否を確認する。
const ackFixtures = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-csi-worker-ack-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  ackPath: string;
  workerAck: string;
  boot: unknown;
  expectedPod: ManagedCsiPodIdentity;
  request: ManagedCsiAckRequest;
  response: ManagedCsiAckResponse;
};

// 【補足】テスト用ヘルパー: value を深いコピー（structuredClone）し、'a.b.c' 形式の path が
// 指す 1 か所だけを replacement に置き換えたものを返す。元のフィクスチャは変更しない。
// 例: changedAck(req, 'reference.callId', 'bad\n') → req.reference.callId だけが 'bad\n' のコピー。
// parts.at(-1)! の ! は「undefined ではない」と型チェッカーに伝える非 null アサーション。
function changedAck(
  value: unknown,
  path: string,
  replacement: unknown,
): unknown {
  const copy = structuredClone(value) as Record<string, unknown>;
  const parts = path.split('.');
  let at = copy;
  for (const key of parts.slice(0, -1)) at = at[key] as Record<string, unknown>;
  at[parts.at(-1)!] = replacement;
  return copy;
}

describe('closed original CSI worker ACK envelope', () => {
  const boot = parseManagedCsiBoot(ackFixtures.boot);
  // 【補足】ACK リクエスト解析を、共通の boot と期待 Pod で呼ぶための短縮関数。
  const parse = (value: unknown) =>
    parseManagedCsiAckRequest(value, boot, ackFixtures.expectedPod);
  // 【補足】正常系: 共有フィクスチャのリクエスト/レスポンスがそのまま受理されること。
  // 加えて、リクエスト側の参照（Runtime セッション/プロンプト ID）とレスポンス側の
  // captureIdentity（Harness セッション/ターン ID）が別の値であることを確認し、
  // 2 種類のセッション ID を取り違えていない（同じ値なら偶然通るテストになってしまう）ことを担保する。
  // 最後にレスポンスが ACK の上限 16 KiB 未満に収まることも確認する。
  it('accepts the bounded shared fixture with distinct Runtime and Harness Sessions', () => {
    expect(ackFixtures.ackPath).toBe(MANAGED_CSI_ACK_PATH);
    expect(ackFixtures.workerAck).toBe(MANAGED_CSI_WORKER_ACK_PROTOCOL);
    expect(parse(ackFixtures.request)).toEqual(ackFixtures.request);
    expect(
      parseManagedCsiAckResponse(
        ackFixtures.response,
        boot,
        ackFixtures.expectedPod,
      ),
    ).toEqual(ackFixtures.response);
    expect(ackFixtures.request.reference.sessionId).not.toBe(
      ackFixtures.response.captureIdentity.sessionId,
    );
    expect(ackFixtures.request.reference.promptId).not.toBe(
      ackFixtures.response.captureIdentity.turnId,
    );
    expect(
      Buffer.byteLength(JSON.stringify(ackFixtures.response)),
    ).toBeLessThan(16 * 1024);
  });
  it.each([
    // 【補足】[壊すパス, 差し替える値, 期待 HTTP ステータス] の表。
    // 400 = 形式不正（余分なキー、UUID でない、制御文字・孤立サロゲート・非正規化 Unicode、
    //       長さ超過、0 や小数や安全整数超えの revision、manifest の種類違いなど）。
    // 409 = 形式は正しいが、このワーカーの状態と食い違う（プロトコル版・ランタイム世代・
    //       予約リビジョン・Pod UID が違う）。
    // 例: 'e\u0301'（e + 結合アクセント）は NFC 正規化されていない文字列なので拒否される。
    ['extra', true, 400],
    ['retirementId', 'NOT-UUID', 400],
    ['workerAck', 'managed-csi-original-worker-ack/2', 409],
    ['protocolVersion', 2, 409],
    ['context.token', 'must-not-be-accepted', 400],
    ['context.runtimeIncarnation', 'replacement', 409],
    ['storage.reservationRevision', '2', 409],
    ['pod.uid', '11111111-2222-3333-4444-555555555556', 409],
    ['reference.extra', true, 400],
    ['reference.sessionId', 'e\u0301', 400],
    ['reference.promptId', '\ud800', 400],
    ['reference.callId', 'bad\n', 400],
    ['reference.callId', 'é'.repeat(257), 400],
    ['reference.argsDigest', 'a'.repeat(63), 400],
    ['acknowledgement.extra', true, 400],
    ['acknowledgement.executionCallId', '', 400],
    ['acknowledgement.deliveryStatus', 'blocked', 400],
    ['acknowledgement.historyRevision', null, 400],
    ['acknowledgement.historyRevision', 0, 400],
    ['acknowledgement.historyRevision', 1.5, 400],
    ['acknowledgement.historyRevision', Number.MAX_SAFE_INTEGER + 1, 400],
    ['acknowledgement.manifest', null, 400],
    ['acknowledgement.manifest.extra', true, 400],
    ['acknowledgement.manifest.kind', 'managed-checkpoint', 400],
    ['acknowledgement.manifest.schemaVersion', 2, 400],
    ['acknowledgement.manifest.byteLength', 0, 400],
    ['acknowledgement.manifest.byteLength', 65537, 400],
    ['acknowledgement.manifest.digest', 'sha256:' + 'b'.repeat(64), 400],
    // 【補足】テスト名の「before ACK mutation」: 検証は ACK の状態変更より前に行われ、
    // 不正入力では何も書き換わらないことを意図している。parse が成功してしまったら
    // 'accepted' を投げてテストを失敗させ、catch 側でエラーの型と status を確認する。
  ] as const)('rejects %s before ACK mutation', (path, value, status) => {
    try {
      parse(changedAck(ackFixtures.request, path, value));
      throw new Error('accepted');
    } catch (error) {
      expect(error).toBeInstanceOf(ManagedCsiAckRequestError);
      expect((error as ManagedCsiAckRequestError).status).toBe(status);
    }
  });
  // 【補足】(1) トップレベルのキーを 1 つずつ欠落させると必ず拒否される（必須項目の確認）。
  // (2) 解析結果のネストしたオブジェクトは入力とは別インスタンス（not.toBe は参照の同一性比較）。
  //     呼び出し元が後から入力オブジェクトを書き換えても、検証済みの値が変わらないことを保証する。
  it('requires every original request field and returns independent closed copies', () => {
    for (const key of Object.keys(ackFixtures.request)) {
      const copy = { ...ackFixtures.request } as Record<string, unknown>;
      delete copy[key];
      expect(() => parse(copy)).toThrow(ManagedCsiAckRequestError);
    }
    const actual = parse(ackFixtures.request);
    expect(actual.reference).not.toBe(ackFixtures.request.reference);
    expect(actual.acknowledgement.manifest).not.toBe(
      ackFixtures.request.acknowledgement.manifest,
    );
    expect(actual.storage).not.toBe(ackFixtures.request.storage);
    expect(actual.pod).not.toBe(ackFixtures.request.pod);
  });
  // 【補足】キーの順序を逆にしても同じ結果になること（順序に依存しない）と、
  // historyRevision の上限値 Number.MAX_SAFE_INTEGER（2^53-1、JS の数値で正確に表せる最大整数）は受理されることを確認。
  it('accepts property-order-independent copies and positive safe receipt sequences', () => {
    const reordered = Object.fromEntries(
      Object.entries(ackFixtures.request).reverse(),
    );
    expect(parse(reordered)).toEqual(ackFixtures.request);
    expect(
      parse(
        changedAck(
          ackFixtures.request,
          'acknowledgement.historyRevision',
          Number.MAX_SAFE_INTEGER,
        ),
      ).acknowledgement.historyRevision,
    ).toBe(Number.MAX_SAFE_INTEGER);
  });
  it.each([
    ['extra', true],
    // 【補足】レスポンス側の拒否ケース。state が 'ACKNOWLEDGED' 以外、captureIdentity の
    // テナント・呼び出し ID・ダイジェスト・世代番号などがリクエストと食い違う「混線した」応答や、
    // 先頭 0 付き / int64 超えの世代番号、大文字を含む captureId などの形式不正をすべて拒否する。
    ['state', 'DRAINED'],
    ['captureIdentity.extra', true],
    ['captureIdentity.tenantId', 'other'],
    ['captureIdentity.callId', 'other'],
    ['captureIdentity.executionCallId', 'other'],
    ['captureIdentity.invocationDigest', 'c'.repeat(64)],
    ['captureIdentity.bindingGeneration', '09'],
    ['captureIdentity.bindingGeneration', '9223372036854775808'],
    ['captureIdentity.revision', 2],
    ['captureIdentity.captureId', 'Capture-A'],
    ['captureIdentity.sessionId', 'e\u0301'],
    ['captureIdentity.turnId', '\ud800'],
  ])('rejects a crossed or malformed positive response %s', (path, value) => {
    expect(() =>
      parseManagedCsiAckResponse(
        changedAck(ackFixtures.response, path, value),
        boot,
        ackFixtures.expectedPod,
      ),
    ).toThrow(ManagedCsiAckRequestError);
  });
});

// 【補足】parseManagedCsiAckJson（ACK 本文の生バイト列 → JSON）の厳格性テスト。
// 通常の JSON.parse は '1.0' も '1e0' も同じ 1 として読んでしまうが、署名やダイジェストを
// 扱う文書では「同じ値の別表記」を許すと正規形（canonical form）が崩れるため拒否する。
describe('CSI ACK strict raw JSON', () => {
  it('accepts canonical integer JSON emitted by the original client', () => {
    expect(
      parseManagedCsiAckJson(Buffer.from(JSON.stringify(ackFixtures.request))),
    ).toEqual(ackFixtures.request);
  });
  // 【補足】許可されるのは先頭 0 なしの正の整数表記のみ。'1.0000000000000001' は
  // double では 1 に丸められてしまう例で、元のソース文字列で判定していることを確かめる。
  it.each(['1.0000000000000001', '1.0', '1e0', '0', '-0', '-1'])(
    'refuses raw noncanonical numeric literal %s',
    (number) => {
      expect(() =>
        parseManagedCsiAckJson(Buffer.from('{"counter":' + number + '}')),
      ).toThrow();
    },
  );
  // 【補足】(1) 0xff を含む不正な UTF-8、(2) "x" と "\u0078"（エスケープ表記の x）という
  // 実質同じキーの重複、(3) 16 KiB の上限を超えるバイト列（空白の水増し）をいずれも拒否する。
  // 重複キーは JSON.parse だと後勝ちで黙って通るため、検証のすり抜けに使われうる。
  it('rejects invalid UTF8, duplicate escaped keys and bytes beyond the fixed bound', () => {
    expect(() =>
      parseManagedCsiAckJson(
        Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]),
      ),
    ).toThrow();
    expect(() =>
      parseManagedCsiAckJson(Buffer.from('{"x":1,"\\u0078":1}')),
    ).toThrow();
    expect(() =>
      parseManagedCsiAckJson(
        Buffer.from(
          JSON.stringify(ackFixtures.request) + ' '.repeat(16 * 1024),
        ),
      ),
    ).toThrow();
  });
});
