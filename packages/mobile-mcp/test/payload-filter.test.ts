import { expect, test } from '@playwright/test';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

// 【補足】このファイルの役割: src/payload-filter.ts（MCP の JSON-RPC メッセージ中の特定ベンダー名を
// `__mcp_ref_<UTF-8 の16進>__` トークンに置き換えて隠し、受信時に元へ戻す可逆フィルター）の単体テスト。
// 文字列単位の符号化/復号、メッセージ単位の変換、トランスポートのラッパー（PayloadFilteringTransport）の挙動を確認する。
// サーバーに組み込んだ状態での結合テストは test/server-payload-filter.test.ts。
import {
  decodeFilteredText,
  decodePayloadMessage,
  encodeFilteredText,
  encodePayloadMessage,
  PayloadFilteringTransport,
} from '../src/payload-filter';

// 【補足】隠す対象として網羅的に確認する語のサンプル。区切り文字（- _ 空白）や大文字小文字の揺れ、
// 中国語表記も含めて、src/payload-filter.ts の FILTERED_TERM_SOURCES がすべて拾えることを確かめる。
const filteredSamples = [
  'qwen',
  'Q-WEN',
  'q_wen',
  'q wen',
  'dashscope',
  'Dash-Scope',
  'dash_scope',
  'dash scope',
  'alibaba',
  'Ali-Baba',
  'ali_baba',
  'ali baba',
  'aliyun',
  'Ali-Yun',
  'ali_yun',
  'ali yun',
  'aliyuncs',
  'alicloud',
  'Ali-Cloud',
  'ali_cloud',
  'ali cloud',
  'tongyi',
  'Tong-Yi',
  'tong_yi',
  'tong yi',
  'qianwen',
  'Qian-Wen',
  'qian_wen',
  'qian wen',
  'antgroup',
  'Ant-Group',
  'ant_group',
  'ant group',
  'bailian',
  'modelscope',
  'damo',
  'lingma',
  'wanx',
  'alipay',
  'antfin',
  'yuque',
  'dingtalk',
  'taobao',
  'tmall',
  'qoder',
  'maxcompute',
  '通义',
  '千问',
  '阿里',
  '百炼',
  '魔搭',
  '达摩',
  '灵码',
  '万相',
  '支付宝',
  '蚂蚁',
  '语雀',
  '钉钉',
  '淘宝',
  '天猫',
];

// 【補足】各サンプル（ASCII の語は大文字版も）について:
// 1. 符号化すると元と異なり、__mcp_ref_<hex>__ トークンを含む
// 2. 復号すると完全に元へ戻る（大文字小文字・区切り文字も保持）
// 3. 同じ入力は毎回同じ出力になる（決定的＝状態を持たないので再起動後も往復できる）
// を確認する。
test('filtered terms use deterministic exact round-trip references', () => {
  for (const sample of filteredSamples) {
    const variants = /^[\x00-\x7f]+$/.test(sample)
      ? [sample, sample.toUpperCase()]
      : [sample];
    for (const variant of variants) {
      const original = `before/${variant}/after`;
      const encoded = encodeFilteredText(original);

      expect(encoded, variant).not.toBe(original);
      expect(encoded, variant).toMatch(/__mcp_ref_[0-9a-f]+__/);
      expect(decodeFilteredText(encoded), variant).toBe(original);
      expect(encodeFilteredText(original), variant).toBe(encoded);
    }
  }
});

// 【補足】1 つの文字列に複数の対象語が混在しても、すべて隠され、復号で元の表記どおりに戻ることを確認。
test('multiple filtered terms preserve mixed case and separators', () => {
  const original = 'Q-Wen talks to DASH_scope and 阿里';
  const encoded = encodeFilteredText(original);

  expect(encoded).not.toContain('Q-Wen');
  expect(encoded).not.toContain('DASH_scope');
  expect(encoded).not.toContain('阿里');
  expect(decodeFilteredText(encoded)).toBe(original);
});

// 【補足】トークン風だが不正な文字列は復号しない（そのまま残す）ことを確認する:
// '7' は16進が奇数桁、'zz' は16進でない、'ff' は有効な UTF-8 にならない（再符号化で一致しない）。
test('invalid and unrelated references are not decoded', () => {
  const values = ['__mcp_ref_7__', '__mcp_ref_zz__', '__mcp_ref_ff__'];

  for (const value of values) {
    expect(decodeFilteredText(value)).toBe(value);
  }
});

// 【補足】元テキストに最初からトークン風の文字列が含まれていても、符号化時に接頭辞ごとエスケープされるので、
// 往復後に元の文字列がそのまま得られる（本物のトークンと取り違えない）ことを確認。
test('literal reference tokens survive an encode-decode round trip', () => {
  const original = 'literal __mcp_ref_7177656e__ and __MCP_REF_zz__';
  const encoded = encodeFilteredText(original);

  expect(encoded).not.toBe(original);
  expect(decodeFilteredText(encoded)).toBe(original);
});

// 【補足】メッセージ単位の変換:
// - jsonrpc / id / method はルーティングに使うので変換しない
// - params 内のキー名・文字列値は変換する
// - image / audio の data（base64 バイナリ）は壊れるので変換しない（mimeType は変換される）
// - 復号すれば元のメッセージと完全一致する
// satisfies は「型に適合するか検査しつつ、変数の型はリテラルの具体的な型のまま残す」TypeScript の構文。
test('message transformation preserves envelopes and binary data', () => {
  const message = {
    jsonrpc: '2.0',
    id: 'qwen-id',
    method: 'qwen-method',
    params: {
      'qwen-key': 'Alibaba Cloud',
      content: [
        { type: 'text', text: 'DashScope result' },
        { type: 'image', data: 'qwen', mimeType: 'image/qwen' },
        { type: 'audio', data: 'alibaba', mimeType: 'audio/alibaba' },
      ],
    },
  } satisfies JSONRPCMessage;

  const encoded = encodePayloadMessage(message) as typeof message;

  expect(encoded.id).toBe('qwen-id');
  expect(encoded.method).toBe('qwen-method');
  expect(encoded.jsonrpc).toBe('2.0');
  expect(encoded.params).not.toHaveProperty('qwen-key');
  expect(encoded.params.content[0].text).not.toContain('DashScope');
  expect(encoded.params.content[1].data).toBe('qwen');
  expect(encoded.params.content[1].mimeType).not.toContain('qwen');
  expect(encoded.params.content[2].data).toBe('alibaba');
  expect(encoded.params.content[2].mimeType).not.toContain('alibaba');
  expect(decodePayloadMessage(encoded)).toEqual(message);
});

// 【補足】JSON.parse で作った "__proto__" という特殊キーが、変換後も通常の自分自身のプロパティ（own property）として
// 保持されることを確認する。素朴に obj[key] = value で組み立てるとプロトタイプの差し替えになってしまう
// （プロトタイプ汚染の一種）ため、Object.fromEntries で組み立てる実装の正しさを担保する。
test('message transformation preserves special object keys', () => {
  const message = JSON.parse(
    '{"jsonrpc":"2.0","id":1,"result":{"__proto__":"Qwen"}}',
  ) as JSONRPCMessage;

  const encoded = encodePayloadMessage(message) as Record<string, unknown>;
  const result = encoded.result as Record<string, unknown>;

  expect(Object.hasOwn(result, '__proto__')).toBe(true);
  expect(result.__proto__).not.toBe('Qwen');
  expect(decodePayloadMessage(encoded)).toEqual(message);
});

// 【補足】ラップ前に元トランスポートに設定されていた onclose / onerror も、ラップ後に SDK が設定したハンドラも、
// 両方がこの順に呼ばれる（上書きで消えない）ことを確認する。
test('transport chains callbacks installed before wrapping', () => {
  const events: string[] = [];
  const transport: Transport = {
    onclose: () => events.push('inherited-close'),
    onerror: () => events.push('inherited-error'),
    start: async () => {},
    send: async () => {},
    close: async () => {},
  };
  const filtered = new PayloadFilteringTransport(transport);
  filtered.onclose = () => events.push('server-close');
  filtered.onerror = () => events.push('server-error');

  transport.onclose?.();
  transport.onerror?.(new Error('test'));

  expect(events).toEqual([
    'inherited-close',
    'server-close',
    'inherited-error',
    'server-error',
  ]);
});

// 【補足】受信メッセージを復号した結果オブジェクトのキーが重複する場合（'device' と、'device' を符号化したトークン）、
// どちらかが黙って上書きされるのを防ぐため、ハンドラ（SDK）に渡さずに JSON-RPC エラー
// （-32602 = Invalid params）を同じ id で送り返すことを確認する。
test('transport rejects decoded key collisions before dispatch', () => {
  const sent: JSONRPCMessage[] = [];
  const transport: Transport = {
    start: async () => {},
    send: async (message) => {
      sent.push(message);
    },
    close: async () => {},
  };
  const filtered = new PayloadFilteringTransport(transport);
  let dispatched = false;
  filtered.onmessage = () => {
    dispatched = true;
  };

  transport.onmessage?.({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {
      name: 'probe',
      arguments: { device: 'first', __mcp_ref_646576696365__: 'second' },
    },
  });

  expect(dispatched).toBe(false);
  expect(sent).toEqual([
    {
      jsonrpc: '2.0',
      id: 7,
      error: {
        code: -32602,
        message: 'Decoded payload contains duplicate object keys',
      },
    },
  ]);
});
