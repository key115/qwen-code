// 【補足】このファイルの役割:
// Java の CsiNativeActivationProofTest が使う csi-native-json-fixture.json を作る生成スクリプト（出力は標準出力）。
// 目的は「JSON の数値・文字列表現が TypeScript と Java で同じダイジェストになるか」を確かめること。
// ジャーナルのダイジェストは JSON 文字列のハッシュなので、-0、極小値、1e21 のような浮動小数点の境界値や、
// サロゲート文字・制御文字・数字キーの並び順などで両言語の JSON 直列化がずれると検証に失敗する。
// そこで本番の TypeScript 関数（イベント解析・ダイジェスト計算・トランザクション記述）で正解データを作り、
// Java 側でも同じ値になるかを比較する。
// 【補足】実行はリポジトリのルートで行う（モジュールのパスが process.cwd() 基準のため）。
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const moduleUrl = (path) => pathToFileURL(`${process.cwd()}/${path}`).href;
const { parseManagedSessionEvent, managedSessionEventsDigest } = await import(
  moduleUrl('packages/core/dist/src/managed-runtime/managed-session-records.js')
);
const { describeTransaction } = await import(
  moduleUrl(
    'packages/core/dist/src/managed-runtime/http-managed-session-store.js',
  )
);
const { managedToolDigest } = await import(
  moduleUrl('packages/core/dist/src/tools/managed-tool-protocol.js')
);
const sessionKey = {
  tenantId: 'native-json-tenant',
  workspaceId: 'native-json-workspace',
  sessionId: 'f32ab418-9bf2-4f69-88e6-77ac5512bfb9',
};
const cwd = '/workspace';
const parentUuid = '00000000-0000-4000-8000-000000000001';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const encode = (records) =>
  Buffer.from(records.map((record) => JSON.stringify(record) + '\n').join(''));

// 【補足】任意の JSON 値 target を、取り消し要求イベント（cancel.requested）の payload.target に埋め込み、
// 「イベント 1 件 + コミットマーカー 1 件」の最小トランザクションを組み立てる。
// 戻り値は、そのレコードバイト（base64）・ダイジェスト・本番の describeTransaction() が作るメタデータ。
function produce(name, target) {
  const event = parseManagedSessionEvent({
    v: 1,
    sequence: 1,
    eventId: 'native-json-event',
    sessionKey,
    kind: 'cancel.requested',
    occurredAt: 1700000000000,
    payload: {
      requestId: 'native-json-request',
      target,
      reason: 'digest fixture',
      requestedBy: 'trusted-entry-fixture',
    },
  });
  const marker = {
    transactionId: 'native-json-transaction',
    commandId: 'native-json-command',
    operation: 'requestCancel',
    contentDigest: managedToolDigest(event.payload),
    firstSequence: 1,
    lastSequence: 1,
    eventCount: 1,
    eventsDigest: managedSessionEventsDigest([event]),
    previousCommitDigest: null,
  };
  const record = (uuid, parent, subtype, managedSession) => ({
    uuid,
    parentUuid: parent,
    sessionId: sessionKey.sessionId,
    timestamp: '2023-11-14T22:13:20.000Z',
    type: 'system',
    subtype,
    cwd,
    version: 'native-json-test',
    managedSession,
  });
  const records = [
    record(
      '00000000-0000-4000-8000-000000000002',
      parentUuid,
      'managed_session_event_v1',
      event,
    ),
    record(
      '00000000-0000-4000-8000-000000000003',
      '00000000-0000-4000-8000-000000000002',
      'managed_session_commit_v1',
      marker,
    ),
  ];
  const bytes = encode(records);
  const metadata = describeTransaction(records, bytes, 1, sessionKey);
  return {
    name,
    recordBytesBase64: bytes.toString('base64'),
    recordDigest: hash(bytes),
    metadata,
  };
}

// 【補足】64 ビットのビット列（BigInt）を IEEE 754 倍精度浮動小数点（double）として解釈する。
// Java の Double.longBitsToDouble() に相当。
const fromBits = (bits) => {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(bits);
  return buffer.readDoubleBE();
};
// 【補足】数値の境界値: ±0、最小・最大値、指数表記に切り替わる境目（1e-7 / 1e21 など）、
// 2^53（整数を正確に表せる上限）、および 16 進ビット列で指定した「最短表現の丸めが紛らわしい」値とその負数。
const boundaries = [
  0,
  -0,
  -1,
  0.125,
  Number.MIN_VALUE,
  -Number.MIN_VALUE,
  Number.MAX_VALUE,
  -Number.MAX_VALUE,
  1e-7,
  1e-6,
  1e20,
  1e21,
  9007199254740992,
  1000000000000000100,
  ...[
    '0000000000000002',
    '0000000000000003',
    '000fffffffffffff',
    '0010000000000000',
    '3eb0c6f7a0b5ed8c',
    '3eb0c6f7a0b5ed8d',
    '3eb0c6f7a0b5ed8e',
    '444b1ae4d6e2ef4e',
    '444b1ae4d6e2ef4f',
    '444b1ae4d6e2ef50',
    '43143ff3c1cb0959',
    '43143ff3c1cb095a',
    '43143ff3c1cb095b',
    '4430000000000000',
    '3fd5555555555555',
  ].flatMap((hex) => {
    const value = fromBits(BigInt(`0x${hex}`));
    return [value, -value];
  }),
];
// 【補足】固定シードの擬似乱数（64 ビット線形合同法、末尾の n は BigInt リテラル）で、
// 有限な double をランダムに 256 個作る。シード固定なので毎回同じ値になる。
let state = 0x4b325f6e61746976n;
const sampled = [];
while (sampled.length < 256) {
  state = BigInt.asUintN(
    64,
    state * 6364136223846793005n + 1442695040888963407n,
  );
  const value = fromBits(state);
  if (Number.isFinite(value)) sampled.push(value);
}
// 【補足】文字列・キーの境界値: 数字キー（JS のオブジェクトは整数風キーを昇順に並べ替える）、
// 対になっていないサロゲート（\ud800 など）、絵文字、私用領域文字、制御文字やエスケープが必要な文字、
// JSON っぽい文字列、入れ子の配列・オブジェクト。
const strings = {
  10: 'ten',
  2: 'two',
  0: 'zero',
  '01': 'leading',
  4294967295: 'large',
  '\ud800': '\ud800',
  '\udfff': '\udfff',
  '\u{1f600}': '\u{1f600}',
  '\ue000': '\ue000',
  controls: '\u0000\b\f\n\r\t"\\/\u2028\u2029',
  payloadJson: '{"2":2.0, "10":-0, "a":1e0}',
  nested: [null, true, false, { z: -0.125, a: 1e21 }],
};
const cases = [
  produce('boundaries-and-strings', { values: boundaries, strings }),
  produce('seeded-binary64', sampled),
  produce('scalar-zero', 0),
  produce('scalar-rounded-integer', 9007199254740992),
];
// 【補足】不正なコミットマーカーの例を作る。operation / contentDigest / previousCommitDigest の各フィールドを
// 数値（-0.125）や真偽値（false）に差し替え、ダイジェストだけは付け直す（3 × 2 = 6 件）。
// Java 側が「ダイジェストが合っていても型が不正なら拒否する」ことの検証に使う。
const malformedMarkers = [];
for (const field of ['operation', 'contentDigest', 'previousCommitDigest']) {
  for (const value of [-0.125, false]) {
    const records = Buffer.from(cases[2].recordBytesBase64, 'base64')
      .toString('utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const marker = records[1].managedSession;
    marker[field] = value;
    const bytes = encode(records);
    malformedMarkers.push({
      name: `${field}:${value}`,
      recordBytesBase64: bytes.toString('base64'),
      recordDigest: hash(bytes),
      metadata: {
        ...cases[2].metadata,
        [field]: value,
        commitDigest: managedToolDigest(marker),
      },
    });
  }
}
process.stdout.write(
  JSON.stringify(
    {
      provenance:
        'Actual built TypeScript digest/descriptor functions; synthetic test envelopes. No SQL or authority admission.',
      sessionKey,
      cwd,
      parentUuid,
      cases,
      malformedMarkers,
    },
    null,
    2,
  ) + '\n',
);
