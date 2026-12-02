/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  buildAuthLine,
  buildDeliveryStatusFrame,
  buildUserFrame,
  canonicalizeMsgId,
  describeDeliveryStatus,
  describeDropReason,
  encodePeerFrame,
  MAX_DROPPED_MSG_IDS,
  MAX_RETAINED_REPLY_TOKEN_CHARS,
  parsePeerAuthLine,
  parsePeerFrame,
  PEER_FRAME_VERSION,
  type PeerFrame,
} from './peer-frames.js';

// 【補足】このファイルの役割: peer-frames.ts（セッション間メッセージングの NDJSON ワイヤーフォーマット）の
// 単体テスト。フレームは別プロセスから届く信頼できない入力なので、parsePeerFrame() /
// parsePeerAuthLine() が不正な形を null で弾き、正当なものだけを型付きで返すことを網羅的に確認する。
// 受信側の呼び出し元は uds-inbox.ts の接続ハンドラ（1 行ごとに解析）、送信側の生成関数
// （buildUserFrame / buildDeliveryStatusFrame / buildAuthLine / encodePeerFrame）は
// peer-send.ts と uds-client.ts から使われる。特に msgId の形の制約は、/peers コマンドで
// 保留メッセージを ID 指定で承認/拒否できること（タイプ可能なハンドル）を保証するためのもの。

// 【補足】値を JSON 文字列（NDJSON の 1 行分、改行なし）にするヘルパー。
function line(value: unknown): string {
  return JSON.stringify(value);
}

// 【補足】最小限の正当な 'user' フレーム。各テストはこれを部分的に上書きして異常系を作る。
const validUser = {
  msgV: 1,
  msgId: 'abc',
  type: 'user',
  priority: 'next',
  message: { role: 'user', content: 'hello' },
};

/** Parses `validUser` with `over` spread on top. （`validUser` に `over` を上書きしてから解析する。） */
const parseUser = (over: Record<string, unknown>) =>
  parsePeerFrame(line({ ...validUser, ...over }));

/** Encodes `frame`, then parses the line back. （`frame` をエンコードし、その行を解析し直す。） */
// 【補足】encodePeerFrame は末尾に改行を付けるので trimEnd() で落としてから解析する。
const roundTrip = (frame: PeerFrame) =>
  parsePeerFrame(encodePeerFrame(frame).trimEnd());

// 【補足】'user' フレーム（相手モデルへ届けるメッセージ本体）の解析: 正常系と、各フィールドの検証規則。
describe('parsePeerFrame — user frames', () => {
  it('parses a minimal valid frame', () => {
    const frame = parsePeerFrame(line(validUser));
    expect(frame).toMatchObject({
      type: 'user',
      msgId: 'abc',
      priority: 'next',
      message: { role: 'user', content: 'hello' },
    });
  });

  // 【補足】from（返信アドレス）・fromName（表示名）・fromMode（送信元の承認モード）がそのまま通ること。
  // これらは送信者の自己申告で未認証だが、返信ルーティングや表示に使われる。
  it('carries from, fromName and fromMode through', () => {
    const sender = {
      from: '/run/user/1000/qwen-socks/9.sock',
      fromName: 'app-ab',
      fromMode: 'bypass',
    };
    expect(parseUser(sender)).toMatchObject(sender);
  });

  it('carries the recipient session id through', () => {
    expect(parseUser({ toSessionId: 'sess-9' })).toMatchObject({
      toSessionId: 'sess-9',
    });
  });

  it('delivers a message whose reply token is too large to retain', () => {
    // The token only routes the receipt, and the bound is applied where
    // it is held (`peer-drop-reports.ts`). Refusing the frame here would
    // lose an ordinary message over a field that says nothing about it.
    // トークンは受領通知のルーティングにしか使わず、上限はそれを保持する場所（`peer-drop-reports.ts`）
    // で適用される。ここでフレームを拒否すると、メッセージ自体について何も語らないフィールドのせいで
    // 普通のメッセージを失うことになる。
    // 【補足】`frame && 'message' in frame && …` は、null チェックと 'user' フレームへの型の絞り込み
    // （in 演算子による型ガード）を兼ねた書き方。
    const frame = parseUser({
      replyToken: 'x'.repeat(MAX_RETAINED_REPLY_TOKEN_CHARS + 1),
    });
    expect(frame).not.toBeNull();
    expect(frame && 'message' in frame && frame.message.content).toBe('hello');
  });

  // 【補足】不正な型のオプション項目は、フレーム全体を拒否せずその項目だけを捨てる（宛先なし扱い）。
  it('treats a non-string toSessionId as unaddressed', () => {
    const frame = parseUser({ toSessionId: 7 });
    expect(frame).not.toBeNull();
    expect(frame && 'toSessionId' in frame).toBe(false);
  });

  // 【補足】fromMode は既知の値（'bypass' / 'prompting' 等）以外は信用せず落とす。
  it('drops an unrecognized fromMode rather than trusting it', () => {
    const frame = parseUser({ fromMode: 'root' });
    expect(frame).not.toBeNull();
    expect(frame && 'fromMode' in frame).toBe(false);
  });

  // 【補足】priority は 'now'（現在のターンに割り込む）以外はすべて安全側の 'next' に倒す。
  it('defaults an unknown priority to next', () => {
    for (const priority of ['urgent', undefined]) {
      expect(parseUser({ priority })).toMatchObject({ priority: 'next' });
    }
  });

  it('keeps an explicit now priority', () => {
    expect(parseUser({ priority: 'now' })).toMatchObject({ priority: 'now' });
  });

  // 【補足】JSON でない、またはオブジェクトでない行は null（受信側はその行を読み飛ばす）。
  it.each([
    ['not json', 'nonsense{'],
    ['an array', line([validUser])],
    ['a bare string', line('hello')],
    ['null', line(null)],
  ])('rejects %s', (_label, input) => {
    expect(parsePeerFrame(input)).toBeNull();
  });

  // 【補足】必須項目の欠落・型違い・未知の type・role が 'user' 以外（system ロールの偽装を防ぐ）など、
  // フレーム全体を拒否すべきケース。
  it.each([
    ['a missing msgId', { msgId: undefined }],
    ['an empty msgId', { msgId: '' }],
    ['a non-string msgId', { msgId: 7 }],
    ['a missing message', { message: undefined }],
    ['a non-user role', { message: { role: 'system', content: 'x' } }],
    ['empty content', { message: { role: 'user', content: '' } }],
    ['non-string content', { message: { role: 'user', content: 5 } }],
    ['an unknown type', { type: 'shell' }],
    ['a missing msgV', { msgV: undefined }],
  ])('rejects a frame with %s', (_label, input) => {
    expect(parseUser(input)).toBeNull();
  });

  // /peers tokenizes user input on whitespace and prints dash-stripped
  // handles, so an id that contains whitespace or reduces to nothing has
  // no typable handle: one such message defeats per-message review, and
  // a benign-plus-malicious pair forces an `accept all` that releases the
  // malicious entry unreviewed.
  //
  // 日本語
  // /peers はユーザー入力を空白で区切ってトークン化し、ダッシュを除いたハンドルを表示する。そのため
  // 空白を含む ID や、正規化すると空になる ID にはタイプ可能なハンドルが無い。そうしたメッセージが
  // 1 つあればメッセージ単位のレビューが成り立たなくなり、無害なものと悪意あるものの組を送られると
  // `accept all` を強いられ、悪意あるものがレビューされないまま解放されてしまう。
  // 【補足】受理される形は MSG_ID_RE（先頭英数字 + 英数字/_/- で最大 64 文字）。'\u00a0' はノーブレークスペース。
  it.each([
    ['a leading-whitespace msgId', { msgId: ' urgent' }],
    ['an NBSP-prefixed msgId', { msgId: '\u00a0urgent' }],
    ['an internal-whitespace msgId', { msgId: 'task0001 benign update' }],
    ['a trailing-whitespace msgId', { msgId: 'abc ' }],
    ['a dash-only msgId', { msgId: '---' }],
    ['an overlong msgId', { msgId: 'a'.repeat(65) }],
    ['a msgId outside the handle charset', { msgId: 'task/0001' }],
  ])('rejects %s so every held id stays typeable', (_label, input) => {
    expect(parseUser(input)).toBeNull();
  });

  // `all` is the /peers bulk keyword, intercepted before any id
  // resolution: a held message wearing that handle could never be decided
  // individually, and acting on it would decide every held message.
  // `all` は /peers の一括指定キーワードで、ID の解決より前に横取りされる。そのハンドルを持つ保留
  // メッセージは個別に判断できず、それに対して操作すると保留中の全メッセージを判断してしまう。
  // 【補足】canonicalizeMsgId() でダッシュ除去・小文字化した結果が 'all' になる ID（'a-l-l'、'ALL'）も拒否する。
  it.each([
    ['the exact bulk keyword', { msgId: 'all' }],
    ['a dash-spelled bulk keyword', { msgId: 'a-l-l' }],
    ['an upper-case bulk keyword', { msgId: 'ALL' }],
  ])('rejects %s so it cannot alias /peers all', (_label, input) => {
    expect(parseUser(input)).toBeNull();
  });

  // 【補足】正規化結果が 'all' と完全一致する場合だけが拒否対象で、部分一致は許可される。
  it('still admits ids that merely contain the keyword', () => {
    expect(parseUser({ msgId: 'all-nodes-restart-001' })).not.toBeNull();
  });

  // 【補足】buildUserFrame() が生成する UUID 形式の ID は必ず受理されること、そして 64 文字ちょうどは
  // 上限内として受理されること（65 文字は上で拒否済み）の境界値確認。
  it('accepts the id shape legitimate senders produce', () => {
    const frame = buildUserFrame({ content: 'hi' });
    expect(roundTrip(frame)).toMatchObject({ msgId: frame.msgId });
    expect(parseUser({ msgId: 'Task-0001' })).not.toBeNull();
    expect(parseUser({ msgId: 'a'.repeat(64) })).not.toBeNull();
  });

  // 【補足】未来のバージョン（msgV が PEER_FRAME_VERSION より大きい）は推測で解釈せず拒否する。
  it('rejects a frame from a newer protocol rather than guessing', () => {
    expect(parseUser({ msgV: PEER_FRAME_VERSION + 1 })).toBeNull();
  });
});

// 【補足】'control' フレーム（受信側から送信側への配送状況の受領通知 delivery_status）の解析。
describe('parsePeerFrame — control frames', () => {
  const validControl = {
    msgV: 1,
    msgId: 'c1',
    type: 'control',
    action: 'delivery_status',
    status: 'held',
    origMsgId: 'abc',
  };

  it('parses every delivery status, including misaddressed', () => {
    for (const status of [
      'held',
      'denied',
      'expired',
      'delivered',
      'misaddressed',
    ]) {
      expect(parsePeerFrame(line({ ...validControl, status }))).toMatchObject({
        status,
      });
    }
  });

  it('parses a delivery status', () => {
    expect(parsePeerFrame(line(validControl))).toMatchObject({
      type: 'control',
      status: 'held',
      origMsgId: 'abc',
    });
  });

  // 【補足】control フレームにも user フレームと同じ msgId の制約（空白不可・'all' 不可）が掛かる。
  it.each([
    ['an unknown action', { ...validControl, action: 'reboot' }],
    ['an unknown status', { ...validControl, status: 'maybe' }],
    ['a missing origMsgId', { ...validControl, origMsgId: undefined }],
    ['a whitespace-bearing msgId', { ...validControl, msgId: 'has space' }],
    ['a bulk-keyword msgId', { ...validControl, msgId: 'all' }],
  ])('rejects a control frame with %s', (_label, input) => {
    expect(parsePeerFrame(line(input))).toBeNull();
  });
});

// 【補足】canonicalizeMsgId(): ダッシュ除去 + 小文字化。/peers の ID 解決と、受信ゲート
// （inbound-gate.ts）の重複排除が同じ同値関係を使うことを固定する。
describe('canonicalizeMsgId', () => {
  it('is the equivalence /peers resolution and the gate dedupe share', () => {
    expect(canonicalizeMsgId('Task-0001')).toBe(canonicalizeMsgId('task0001'));
    expect(canonicalizeMsgId('ABCDEF')).toBe('abcdef');
  });
});

// 【補足】ラウンドトリップ: build → encode → parse で元のフレームと完全一致（toEqual）すること。
describe('round trip', () => {
  // 【補足】NDJSON なので、エンコード結果は末尾にちょうど 1 つだけ改行を持つ（途中に改行が無い）。
  it('encodes with a trailing newline and parses back', () => {
    const frame = buildUserFrame({ content: 'hi', from: '/tmp/a.sock' });
    const encoded = encodePeerFrame(frame);
    expect(encoded.endsWith('\n')).toBe(true);
    expect(encoded.indexOf('\n')).toBe(encoded.length - 1);
    expect(parsePeerFrame(encoded.trimEnd())).toEqual(frame);
  });

  it('round-trips the recipient session id', () => {
    const frame = buildUserFrame({ content: 'hi', toSessionId: 'sess-9' });
    expect(frame.toSessionId).toBe('sess-9');
    expect(roundTrip(frame)).toEqual(frame);
  });

  // 【補足】値が無いときはキー自体を持たない（`toSessionId: undefined` を書かない）。toEqual での
  // 比較やワイヤー上の表現を安定させるため。
  it('omits the recipient key rather than writing undefined', () => {
    expect('toSessionId' in buildUserFrame({ content: 'hi' })).toBe(false);
  });

  it('round-trips the reply token, and omits its key when absent', () => {
    const frame = buildUserFrame({ content: 'hi', replyToken: 'tok' });
    expect(roundTrip(frame)).toEqual(frame);
    expect('replyToken' in buildUserFrame({ content: 'hi' })).toBe(false);
  });

  it('survives content containing newlines', () => {
    const frame = buildUserFrame({ content: 'line one\nline two' });
    const encoded = encodePeerFrame(frame);
    // JSON escapes the newline, so the frame is still exactly one line.
    // JSON は改行を `\n`（バックスラッシュと n の 2 文字）にエスケープするので、フレームはちょうど 1 行のままになる。
    expect(encoded.split('\n').filter(Boolean)).toHaveLength(1);
    expect(parsePeerFrame(encoded.trimEnd())).toEqual(frame);
  });

  it('gives every frame a distinct id', () => {
    expect(buildUserFrame({ content: 'a' }).msgId).not.toBe(
      buildUserFrame({ content: 'a' }).msgId,
    );
  });
});

// 【補足】配送状況（delivery status）の説明文。describeDeliveryStatus() の英文は control フレームの
// reason として送信側のモデルが読むプロンプトの一部になるので、状態ごとに意味が区別できることを確認する。
describe('delivery status frames', () => {
  it('explains each status', () => {
    expect(describeDeliveryStatus('held')).toContain('review');
    expect(describeDeliveryStatus('denied')).toContain('declined');
    expect(describeDeliveryStatus('expired')).toContain('expired');
    expect(describeDeliveryStatus('delivered')).toContain('released');
    expect(describeDeliveryStatus('misaddressed')).toContain(
      'different session',
    );
    expect(describeDeliveryStatus('misaddressed')).not.toContain('declined');
  });

  it('separates a refusal from a decision', () => {
    // The sender's model acts on these differently: 'denied' is a person
    // saying no and may be worth raising with them, 'refused' means the
    // session takes no peer messages and re-sending is pointless.
    // 送信側のモデルはこれらに対して異なる行動をとる: 'denied' は人が「いいえ」と言ったもので、その人に
    // 相談する価値があるかもしれない。'refused' はそのセッションがピアメッセージを受け付けないことを
    // 意味し、再送は無意味。
    const refused = describeDeliveryStatus('refused');
    expect(refused).toContain('does not accept messages');
    expect(refused).not.toContain('declined');
    expect(describeDeliveryStatus('denied')).not.toContain(
      'does not accept messages',
    );
  });

  it('accepts a refused receipt off the wire', () => {
    const frame = buildDeliveryStatusFrame({
      status: 'refused',
      origMsgId: 'abc',
    });
    const parsed = parsePeerFrame(encodePeerFrame(frame));
    expect(parsed).toMatchObject({ type: 'control', status: 'refused' });
  });

  // 【補足】buildDeliveryStatusFrame() は reason に説明文を埋め込む。送信側は状態→文言の対応表を
  // 持たなくてよい（受信側のバージョンの文言がそのまま届く）。
  it('carries the reason on the frame so the sender need not map it', () => {
    const frame = buildDeliveryStatusFrame({
      status: 'held',
      origMsgId: 'abc',
      from: '/tmp/a.sock',
    });
    expect(frame.reason).toBe(describeDeliveryStatus('held'));
    expect(frame.origMsgId).toBe('abc');
  });
});

// 【補足】認証行（接続の 1 行目で提示するトークン行）。uds-client.ts の sendPeerFrame() が付与し、
// uds-inbox.ts の接続ハンドラが parsePeerAuthLine() で読み取ってトークンを照合する。
describe('auth lines', () => {
  it('round-trips a token on one newline-terminated line', () => {
    const line = buildAuthLine('tok-123');
    expect(line.endsWith('\n')).toBe(true);
    expect(line.indexOf('\n')).toBe(line.length - 1);
    expect(parsePeerAuthLine(line.trimEnd())).toBe('tok-123');
  });

  // 【補足】認証行は通常のフレームとしては解析できない形なので、トークンを要求しない受信箱
  // （requiredToken 未設定）に送られても、単に読み飛ばされるだけで害がない。
  it('is not a peer frame — a tokenless inbox skips it as unparseable', () => {
    expect(parsePeerFrame(buildAuthLine('tok').trimEnd())).toBeNull();
  });

  it('rejects everything that is not exactly an auth line', () => {
    expect(parsePeerAuthLine('not json')).toBeNull();
    expect(parsePeerAuthLine(line({ ...validUser }))).toBeNull();
    const parseAuth = (over: Record<string, unknown>) =>
      parsePeerAuthLine(line({ msgV: 1, type: 'auth', ...over }));
    expect(parseAuth({})).toBeNull();
    expect(parseAuth({ token: '' })).toBeNull();
    expect(parseAuth({ token: 42 })).toBeNull();
    expect(
      parseAuth({ msgV: PEER_FRAME_VERSION + 1, token: 'tok' }),
    ).toBeNull();
  });
});

// 【補足】'dropped' 受領通知: 受信箱がポリシーや人の判断より前に追い返したメッセージの通知。
// dropReason（rate-limited / duplicate / queue-full）と、1 通にまとめた他の ID の一覧 droppedMsgIds を持つ。
// これらの生成・集約は peer-drop-reports.ts が担う。
describe('dropped receipts', () => {
  const tooMany = Array.from(
    { length: MAX_DROPPED_MSG_IDS + 20 },
    (_, index) => `id${index}`,
  );

  type StatusFields = Parameters<typeof buildDeliveryStatusFrame>[0];
  /** A `dropped` receipt for `orig-1`, with `fields` on top. （`orig-1` 宛ての `dropped` 受領通知に `fields` を上書きしたもの。） */
  const buildDropped = (fields: Partial<StatusFields> = {}) =>
    buildDeliveryStatusFrame({
      status: 'dropped',
      origMsgId: 'orig-1',
      ...fields,
    });

  // 【補足】受信側から届いた体の 'dropped' control フレームを、生の JSON から解析するヘルパー。
  function parseControl(over: Record<string, unknown>) {
    return parsePeerFrame(
      JSON.stringify({
        msgV: 1,
        msgId: 'a1',
        type: 'control',
        action: 'delivery_status',
        status: 'dropped',
        origMsgId: 'orig-1',
        ...over,
      }),
    );
  }

  it('parses a drop with its reason and the ids it folds in', () => {
    const folded = { dropReason: 'rate-limited', droppedMsgIds: ['b2', 'c3'] };
    expect(parseControl(folded)).toMatchObject({
      status: 'dropped',
      origMsgId: 'orig-1',
      ...folded,
    });
  });

  it('accepts a drop that names neither', () => {
    const parsed = parseControl({});
    expect(parsed).toMatchObject({ status: 'dropped' });
    expect(parsed).not.toHaveProperty('dropReason');
    expect(parsed).not.toHaveProperty('droppedMsgIds');
  });

  it('ignores a reason it does not know', () => {
    expect(parseControl({ dropReason: 'because' })).not.toHaveProperty(
      'dropReason',
    );
  });

  it('skips ids that could not name a message, keeping the rest', () => {
    // Written by the receiver, but drawn from what senders put on the
    // wire: an id the parser would refuse at the top of a frame must not
    // arrive inside one.
    // 受信側が書くものだが、中身は送信者がワイヤーに載せた値から来ている。フレームの最上位なら
    // パーサーが拒否する ID が、フレームの中に紛れ込んで届いてはならない。
    // 【補足】不正な要素だけを除外し、残り（'b2', 'c3'）は保持する（全体を拒否しない）。
    const parsed = parseControl({
      droppedMsgIds: ['b2', 'has space', '', 'all', '-leading', 42, 'c3'],
    });
    expect(parsed).toMatchObject({ droppedMsgIds: ['b2', 'c3'] });
  });

  it('ignores a list that is not a list', () => {
    expect(parseControl({ droppedMsgIds: 'b2' })).not.toHaveProperty(
      'droppedMsgIds',
    );
  });

  // 【補足】MAX_DROPPED_MSG_IDS（256）を超える一覧は解析時に切り詰められる。
  it('caps how many ids one receipt can settle', () => {
    const parsed = parseControl({ droppedMsgIds: tooMany });
    expect((parsed as { droppedMsgIds?: string[] }).droppedMsgIds).toHaveLength(
      MAX_DROPPED_MSG_IDS,
    );
  });

  it('reads the two fields off no other status', () => {
    // A peer must not be able to settle a list of messages by attaching
    // it to a receipt that says nothing about them.
    // ピアが、それらについて何も語らない受領通知に一覧を添付することで、複数メッセージの決着を
    // つけられてはならない。
    // 【補足】dropReason / droppedMsgIds は status が 'dropped' のときしか読まない。
    const parsed = parseControl({
      status: 'delivered',
      dropReason: 'rate-limited',
      droppedMsgIds: ['b2'],
    });
    expect(parsed).toMatchObject({ status: 'delivered' });
    expect(parsed).not.toHaveProperty('dropReason');
    expect(parsed).not.toHaveProperty('droppedMsgIds');
  });

  it('writes the two fields only when they are given', () => {
    const bare = buildDropped();
    expect(bare).not.toHaveProperty('dropReason');
    expect(bare).not.toHaveProperty('droppedMsgIds');

    const given: Partial<StatusFields> = {
      dropReason: 'queue-full',
      droppedMsgIds: ['b2'],
    };
    expect(buildDropped(given)).toMatchObject(given);
  });

  it('leaves an empty list off the wire', () => {
    const frame = buildDropped({ droppedMsgIds: [] });
    expect(frame).not.toHaveProperty('droppedMsgIds');
  });

  it('round-trips a folded receipt', () => {
    const built = buildDropped({
      from: '/tmp/a.sock',
      dropReason: 'duplicate',
      droppedMsgIds: ['b2', 'c3'],
    });
    expect(roundTrip(built)).toEqual(built);
  });

  it('caps the ids the builder puts on the wire, and round-trips them', () => {
    // The parser's cap and the builder's are separate lines; only a
    // round trip pins them to the same ceiling.
    // パーサー側の上限とビルダー側の上限は別々の行に書かれている。両者を同じ上限に固定できるのは
    // ラウンドトリップだけ。
    const built = buildDropped({
      dropReason: 'rate-limited',
      droppedMsgIds: tooMany,
    });
    expect(built.droppedMsgIds).toHaveLength(MAX_DROPPED_MSG_IDS);
    expect(roundTrip(built)).toEqual(built);
  });

  // 【補足】`as const` は配列リテラルを読み取り専用のタプル（各要素はリテラル型）として推論させる指定。
  // これにより reason が string ではなく 'rate-limited' 等のリテラル型になり、PeerDropReason に渡せる。
  it('explains each reason to the sending session', () => {
    for (const [reason, text] of [
      ['rate-limited', 'you sent faster than that session accepts'],
      ['duplicate', 'it repeated your previous message'],
      ['queue-full', 'its queue of undelivered peer messages was full'],
    ] as const) {
      expect(describeDropReason(reason)).toBe(text);
    }
  });

  it('tells a sender not to re-send', () => {
    expect(describeDeliveryStatus('dropped')).toContain('Treat it as unsent');
  });
});
