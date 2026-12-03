/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PassThrough, Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  StructuredIOReader,
  StructuredInputError,
  parseInboundUserMessage,
  type InboundMessage,
} from './structured-io-reader.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: io/structured-io-reader.ts の StructuredIOReader の単体テスト。
// StructuredIOReader は、SDK 親プロセスから stdin 経由で届く「stream-json」形式
// （1 行 = 1 つの JSON メッセージ。JSON Lines / NDJSON とも呼ぶ）を読み取り、
// 1 メッセージずつ非同期イテレータ（for await で回せる列）として返すクラス。
// 主な検証観点:
//   - フレーミング: 改行区切りで正しく 1 メッセージに分割できるか（JSON 文字列内の改行文字や
//     U+2028/U+2029、UTF-8 マルチバイト文字がチャンク境界で分断されても壊れないか）
//   - 不正な JSON が来たら以降を受け付けずエラーで止まるか、その際に内容（プロンプト等の機微情報）を
//     エラーメッセージやログに出さないか
//   - close() や入力ストリームの終了・破棄・エラー時の終了処理
// 入力には Node.js のストリーム（Readable.from で配列から作る／PassThrough で手動書き込み）を使う。

// 【補足】runLogger.warn をモックに差し替え、ログに機微情報が出ていないかを呼び出し引数で検査できるようにする。
vi.mock('../utils/runLogger.js', () => ({ runLogger: { warn: vi.fn() } }));

// 【補足】テキスト 1 つだけを持つ user メッセージ（SDK のワイヤ形式）を作るヘルパー。
function user(text: string) {
  return {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
  };
}

// 【補足】reader.messages()（非同期イテレータ）を最後まで読み切って配列にするヘルパー。
// `for await` は Promise を返すイテレータを順に待ちながら回す構文。
async function collect(reader: StructuredIOReader): Promise<InboundMessage[]> {
  const messages: InboundMessage[] = [];
  for await (const message of reader.messages()) messages.push(message);
  return messages;
}

// 【補足】指定したチャンク（ストリームに流れてくる断片）の並びで入力を作り、全メッセージを読むヘルパー。
// チャンクの区切り方を変えることで、断片化された受信を再現できる。
function read(chunks: Array<string | Buffer>) {
  return collect(
    new StructuredIOReader({ input: Readable.from(chunks) }),
  );
}

describe('StructuredIOReader wire framing', () => {
  // 【補足】各テスト前にモックの呼び出し履歴を消し、ログ検査が前のテストの影響を受けないようにする。
  beforeEach(() => vi.clearAllMocks());

  // 【補足】本文に改行系の文字（行区切り U+2028、段落区切り U+2029、LF、CRLF、CR）を含んでも、
  // メッセージが途中で分割されず 1 件のまま読めることを確認する。JSON.stringify は \n や \r を
  // エスケープするが U+2028/U+2029 は生のまま出力するため、それらで行分割する実装だと壊れる。
  it.each(['\u2028', '\u2029', '\n', '\r\n', '\r'])(
    'preserves content containing %j as one message',
    async (separator) => {
      const message = user(`12、正文${separator}13、图片说明`);
      expect(await read([JSON.stringify(message) + '\n'])).toEqual([message]);
    },
  );

  // 【補足】1 バイトずつ別チャンクで届く極端なケース。漢字や絵文字は UTF-8 で複数バイトなので、
  // チャンクごとに文字列へ変換すると文字化けする。バイトをまたいで正しく復元できることを確認する。
  it('preserves multibyte text when every UTF-8 byte is a separate chunk', async () => {
    const messages = [user('中文\u2028🙂'), user('尾部\u2029完成')];
    const wire = Buffer.from(
      messages.map((m) => JSON.stringify(m) + '\n').join(''),
    );
    expect(await read(Array.from(wire, (byte) => Buffer.from([byte])))).toEqual(
      messages,
    );
  });

  // 【補足】4MB の Base64 画像を含む大きなメッセージを 64KB ずつのチャンクに分けて送っても、
  // 1 メッセージとして正しく組み立てられることを確認する（画像付きプロンプトの実運用を想定）。
  it('preserves multi-megabyte image data and Unicode separators across chunks', async () => {
    const message = user('12、正文\u202813、图片说明\u2029结束');
    const image = {
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/jpeg',
        data: 'A'.repeat(4 * 1024 * 1024),
      },
    };
    const withImage = {
      ...message,
      message: {
        ...message.message,
        content: [image, ...message.message.content],
      },
    };
    const wire = Buffer.from(JSON.stringify(withImage) + '\n');
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < wire.length; offset += 65536)
      chunks.push(wire.subarray(offset, offset + 65536));
    expect(await read(chunks)).toEqual([withImage]);
  });

  // 【補足】寛容に受け付けるべき入力の確認: CRLF 改行、空行や空白だけの行、先頭の BOM（U+FEFF）、
  // そして末尾に改行が無い最後のメッセージ（EOF で終わる）。Windows 由来の入力などに対応するため。
  it('accepts CRLF, blank lines, BOM and a valid EOF tail', async () => {
    const messages = [user('第一条'), user('最后一条')];
    expect(
      await read([
        ' \r\n\n\uFEFF' + JSON.stringify(messages[0]) + '\r',
        '\n\t\n' + JSON.stringify(messages[1]),
      ]),
    ).toEqual(messages);
  });

  // 【補足】stdin が閉じる（EOF）のを待たず、1 行届いた時点でメッセージを返すことを確認する。
  // SDK との対話は長時間続くため、EOF まで溜め込む実装だと応答できなくなる。
  // close() 後はイテレータが done: true で終わることも確認している。
  it('yields a complete message before stdin ends', async () => {
    const input = new PassThrough();
    const reader = new StructuredIOReader({ input });
    const iterator = reader.messages();
    const next = iterator.next();
    const message = user('不等待 EOF');
    input.write(JSON.stringify(message) + '\n');
    await expect(next).resolves.toMatchObject({ done: false, value: message });
    reader.close();
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
    input.destroy();
  });

  // 【補足】壊れた JSON（改行あり／EOF で途切れ）を受け取ったとき、StructuredInputError
  // （code・行番号・文字数付き）で失敗し、かつ内容をエラーメッセージ・cause・ログのどこにも
  // 含めないことを確認する。入力にはユーザーのプロンプトや画像データが含まれうるため。
  it.each(['\n', ''])(
    'fails on malformed JSON with terminator %j without exposing its content',
    async (terminator) => {
      const privateText = 'PRIVATE_PROMPT_AND_BASE64';
      const invalid = `{"type":"user","message":"${privateText}"`;
      const error = await read([invalid + terminator]).catch((e) => e);
      expect(error).toBeInstanceOf(StructuredInputError);
      expect(error).toMatchObject({
        code: 'invalid_stream_json',
        lineNumber: 1,
        charCount: invalid.length,
      });
      expect(error.message).not.toContain(privateText);
      expect(error.cause).toBeUndefined();
      expect(
        JSON.stringify(vi.mocked(runLogger.warn).mock.calls),
      ).not.toContain(privateText);
    },
  );

  // 【補足】不正な行の後に正しいメッセージが続いても処理しない（エラー後はイテレータを終了する）ことを確認する。
  // ストリームの同期がずれた状態で後続を実行すると、意図しない指示を実行しかねないため。
  it('does not accept later frames after a malformed frame', async () => {
    const input = Readable.from([
      'invalid\n' + JSON.stringify(user('不能执行')) + '\n',
    ]);
    const iterator = new StructuredIOReader({ input }).messages();
    await expect(iterator.next()).rejects.toMatchObject({
      code: 'invalid_stream_json',
    });
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
  });

  // 【補足】単独の CR（\r）はメッセージの区切りとして扱わない。区切りは LF（または CRLF）のみ。
  // そのため CR でつないだ 2 つの JSON は 1 行の不正な JSON としてエラーになる。
  it('does not treat a bare CR between objects as a frame delimiter', async () => {
    await expect(
      read([
        JSON.stringify(user('甲')) + '\r' + JSON.stringify(user('乙')) + '\n',
      ]),
    ).rejects.toMatchObject({ code: 'invalid_stream_json' });
  });

  // 【補足】既知のメッセージ種別（control_request / control_response / control_cancel_request /
  // 旧形式の control_cancel / keep_alive / user）はそのまま通し、未知の type や形式の不正な
  // 制御メッセージは読み飛ばす（ストリーム全体は止めない）ことを確認する。
  // 読み飛ばし時の警告ログに中身（PRIVATE_CONTROL_VALUE）が出ないことも検証する。
  it('retains message routing and rejects invalid control envelopes without logging payloads', async () => {
    const messages = [
      {
        type: 'control_request',
        request_id: 'init',
        request: { subtype: 'initialize' },
      },
      {
        type: 'control_response',
        response: { subtype: 'success', request_id: 'ask', response: {} },
      },
      { type: 'control_cancel_request', request_id: 'cancel' },
      { type: 'control_cancel', request_id: 'legacy' },
      { type: 'keep_alive' },
      user('继续'),
    ];
    const privateText = 'PRIVATE_CONTROL_VALUE';
    const rejected = [
      { type: privateText },
      { type: 'control_request', request: privateText },
      { text: privateText },
    ];
    expect(
      await read(
        [...rejected, ...messages].map((m) => JSON.stringify(m) + '\n'),
      ),
    ).toEqual(messages);
    expect(JSON.stringify(vi.mocked(runLogger.warn).mock.calls)).not.toContain(
      privateText,
    );
  });

  // 【補足】入力待ちの状態で close() すると待機中の next() が done: true で解決すること、
  // そして呼び出し元から受け取った入力ストリームを破棄せず、登録したイベントリスナーを
  // すべて外していること（リスナーのリーク防止）を確認する。stdin は他の処理も使いうるため壊さない。
  it('closing an idle reader unblocks iteration and leaves the caller stream intact', async () => {
    const input = new PassThrough();
    const reader = new StructuredIOReader({ input });
    const next = reader.messages().next();
    reader.close();
    await expect(next).resolves.toMatchObject({ done: true });
    expect(input.destroyed).toBe(false);
    expect(input.listenerCount('data')).toBe(0);
    expect(input.listenerCount('error')).toBe(0);
    expect(input.listenerCount('close')).toBe(0);
    input.destroy();
  });

  // 【補足】読み取り開始前に close() 済みなら、ストリームにリスナーを登録せず即座に空で終わることを確認する。
  it('does not start reading after it has already been closed', async () => {
    const input = new PassThrough();
    const reader = new StructuredIOReader({ input });
    reader.close();
    expect(await collect(reader)).toEqual([]);
    expect(input.listenerCount('data')).toBe(0);
    input.destroy();
  });

  // 【補足】既に破棄済みのストリームを渡しても、永遠に待ち続けず空で完了することを確認する。
  it('completes when the source was already destroyed before reading starts', async () => {
    const input = new PassThrough();
    input.destroy();
    expect(await collect(new StructuredIOReader({ input }))).toEqual([]);
  });

  // 【補足】既に EOF まで読み切られたストリームを渡しても、ハングせず空で完了することを確認する。
  // （'end' イベントは一度しか発火しないため、後から待つと取りこぼしてハングする恐れがある）
  it('completes when the source reached EOF before reading starts', async () => {
    const input = Readable.from([]);
    for await (const _ of input) {
      // 消费既有 EOF，模拟先关闭再创建读取器的时序。
      // 既存の EOF を消費し、「先にストリームが閉じてからリーダーを作る」というタイミングを再現する。
    }
    expect(await collect(new StructuredIOReader({ input }))).toEqual([]);
  });

  // 【補足】入力ストリームがエラーで破棄されたら、正常終了（done）扱いにせず同じエラーで reject することを確認する。
  // 通信障害を「入力が終わった」と誤認して静かに終了しないため。
  it('propagates a source read error instead of treating it as normal EOF', async () => {
    const input = new PassThrough();
    const iterator = new StructuredIOReader({ input }).messages();
    const next = iterator.next();
    const error = new Error('input transport failed');
    input.destroy(error);
    await expect(next).rejects.toBe(error);
  });
});

// 【補足】describe 名（中国語）の意味: 「SDK フレーム内のホスト付加ヘッダー」。
// parseInboundUserMessage() が、ホストアプリが user メッセージに付ける追加情報
// （extra_headers: 下流の HTTP リクエストに付けるヘッダー、custom_context、extra）を扱う仕様の確認。
describe('SDK 帧里的宿主附带头', () => {
  // 【補足】テスト名の意味: 「extra_headers を custom_context / extra と一緒に保持する」。
  it('extra_headers 与 custom_context/extra 一并保留', () => {
    const envelope = {
      ...user('hi'),
      custom_context: { tenant: 't1' },
      extra_headers: { 'X-Host-Trace': 'abc' },
      extra: { submitted_at_ms: 1 },
    };
    expect(parseInboundUserMessage(envelope)).toMatchObject({
      custom_context: { tenant: 't1' },
      extra_headers: { 'X-Host-Trace': 'abc' },
      extra: { submitted_at_ms: 1 },
    });
  });

  // 【補足】テスト名の意味: 「値が文字列でなければフレーム全体を拒否し、中途半端なヘッダーを
  // 処理経路に持ち込まない」。HTTP ヘッダー値は文字列しか許されないため、一部だけ捨てて続行せず
  // メッセージ全体を無効（undefined）とする。
  it('值不是字符串时整帧拒绝，不把半截头带进链路', () => {
    expect(
      parseInboundUserMessage({
        ...user('hi'),
        extra_headers: { 'X-Host-Trace': 1 },
      }),
    ).toBeUndefined();
  });
});
