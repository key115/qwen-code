// 【補足】このファイルの役割: MCP のペイロード（JSON-RPC メッセージ）に含まれる特定のベンダー名
// （qwen、alibaba、dashscope、通义 など）を、モデルに見える形から隠すフィルター。
// 一部の API ルートがこれらの語を含むリクエストを拒否するため、環境変数 MCP_MODEL_PAYLOAD_FILTER=1 の
// ときだけ有効になる（既定は無効）。設計は docs/design/mcp-payload-filter.md。
// 仕組み:
//   - 送信時（サーバー → クライアント/モデル）: 該当語を `__mcp_ref_<UTF-8 の16進>__` というトークンに置換。
//   - 受信時（モデル → サーバー）: トークンを元の文字列に戻す。状態（対応表）を持たない可逆変換なので、
//     プロセス再起動後もアプリ名・パッケージ名などの往復が壊れない。
// 適用箇所: ./server.ts の PayloadFilteredMcpServer.connect() がトランスポートを
// PayloadFilteringTransport で包む（stdio・SSE・テスト用トランスポートすべてに効く）。
// テスト: test/payload-filter.test.ts、test/server-payload-filter.test.ts。
import type {
  JSONRPCMessage,
  MessageExtraInfo,
} from '@modelcontextprotocol/sdk/types.js';
import type {
  Transport,
  TransportSendOptions,
} from '@modelcontextprotocol/sdk/shared/transport.js';

// 【補足】隠す語の正規表現断片。`[-_ ]?` で「q-wen」「dash_scope」「ali cloud」のような区切り違いも拾う。
// 正規表現の選択（|）は左から順に試されるため、'ali[-_ ]?yuncs' を 'ali[-_ ]?yun' より先に置いて
// 長い方を優先させている。中国語の語はそのまま完全一致。
const FILTERED_TERM_SOURCES = [
  'dash[-_ ]?scope',
  'ali[-_ ]?baba',
  'ali[-_ ]?yuncs',
  'ali[-_ ]?yun',
  'ali[-_ ]?cloud',
  'tong[-_ ]?yi',
  'qian[-_ ]?wen',
  'ant[-_ ]?group',
  'modelscope',
  'maxcompute',
  'bailian',
  'dingtalk',
  'lingma',
  'alipay',
  'antfin',
  'taobao',
  'qoder',
  'q[-_ ]?wen',
  'damo',
  'yuque',
  'tmall',
  'wanx',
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

// 【補足】TOKEN_PREFIX_PATTERN: 元テキストに偶然トークン接頭辞が含まれていた場合にそれ自体もエスケープするため。
// REFERENCE_PATTERN: 復号時にトークンを探す。フラグ g=全件、i=大小無視、u=Unicode モード。
const TOKEN_PREFIX = '__mcp_ref_';
const FILTERED_TERM_PATTERN = new RegExp(
  FILTERED_TERM_SOURCES.join('|'),
  'giu',
);
const TOKEN_PREFIX_PATTERN = /__mcp_ref_/giu;
const REFERENCE_PATTERN = /__mcp_ref_([0-9a-f]+)__/giu;

const encodeReference = (value: string): string => {
  const hex = Buffer.from(value, 'utf8').toString('hex');
  return `${TOKEN_PREFIX}${hex}__`;
};

// 【補足】文字列の符号化（送信方向）。手順:
//   1. 元テキスト中の "__mcp_ref_" 自体をトークン化する（復号時に本物のトークンと誤認しないため）。
//   2. 該当語をトークン化する。例: "Open Taobao" → "Open __mcp_ref_54616f62616f__"
// 復号で元に戻すと 1 と 2 の両方が正確に復元される（ラウンドトリップ）。
export const encodeFilteredText = (value: string): string => {
  const escaped = value.replace(TOKEN_PREFIX_PATTERN, encodeReference);
  return escaped.replace(FILTERED_TERM_PATTERN, (match) => {
    const hex = Buffer.from(match, 'utf8').toString('hex');
    return `${TOKEN_PREFIX}${hex}__`;
  });
};

// 【補足】文字列の復号（受信方向）。トークンの 16 進を UTF-8 に戻す。
// 16 進が奇数桁、または UTF-8 として不正（再エンコードして一致しない）ならトークンをそのまま残す。
export const decodeFilteredText = (value: string): string =>
  value.replace(REFERENCE_PATTERN, (reference, hex: string) => {
    if (hex.length % 2 !== 0) {
      return reference;
    }

    const decoded = Buffer.from(hex, 'hex').toString('utf8');
    if (Buffer.from(decoded, 'utf8').toString('hex') !== hex.toLowerCase()) {
      return reference;
    }

    return decoded;
  });

type TransformText = (value: string) => string;

// 【補足】変換後にオブジェクトのキーが重複したことを表す専用エラー。例えば受信 JSON に
// "qwen" と "__mcp_ref_7177656e__" の両キーがあると復号後に同じキーになり、どちらかが黙って
// 上書きされてしまうため、これを検出して要求を拒否する（onmessage 参照）。
class PayloadKeyCollisionError extends Error {}

// 【補足】任意の JSON 値を再帰的にたどり、文字列値とオブジェクトのキーに transformText を適用する。
// image / audio コンテンツの data（base64 のバイナリ）は変換すると壊れるのでそのまま残す。
// 元オブジェクトは変更せず、新しい値を組み立てて返す（イミュータブルな変換）。
const transformPayload = (
  value: unknown,
  transformText: TransformText,
): unknown => {
  if (typeof value === 'string') {
    return transformText(value);
  }

  if (Array.isArray(value)) {
    return value.map((item) => transformPayload(item, transformText));
  }

  if (value === null || typeof value !== 'object') {
    return value;
  }

  const record = value as Record<string, unknown>;
  const binaryContent = record.type === 'image' || record.type === 'audio';
  const transformedEntries: [string, unknown][] = [];
  const transformedKeys = new Set<string>();

  for (const [key, item] of Object.entries(record)) {
    const transformedKey = transformText(key);
    if (transformedKeys.has(transformedKey)) {
      throw new PayloadKeyCollisionError(
        'Decoded payload contains duplicate object keys',
      );
    }
    transformedKeys.add(transformedKey);
    transformedEntries.push([
      transformedKey,
      binaryContent && key === 'data'
        ? item
        : transformPayload(item, transformText),
    ]);
  }

  return Object.fromEntries(transformedEntries);
};

// 【補足】JSON-RPC メッセージのうち params / result / error だけを変換する。
// jsonrpc・id・method は変換しない（ルーティングに使うため、変えるとプロトコルが壊れる）。
const transformMessage = (
  message: JSONRPCMessage,
  transformText: TransformText,
): JSONRPCMessage => {
  const transformed = { ...message } as Record<string, unknown>;

  for (const key of ['params', 'result', 'error']) {
    if (key in transformed) {
      transformed[key] = transformPayload(transformed[key], transformText);
    }
  }

  return transformed as JSONRPCMessage;
};

export const encodePayloadMessage = (message: JSONRPCMessage): JSONRPCMessage =>
  transformMessage(message, encodeFilteredText);

export const decodePayloadMessage = (message: JSONRPCMessage): JSONRPCMessage =>
  transformMessage(message, decodeFilteredText);

// 【補足】MCP SDK の Transport インターフェースを実装するデコレーター（ラッパー）。
// 本物のトランスポートへの send() 前に符号化し、受信（onmessage）時に復号してから SDK に渡す。
// SDK の McpServer は transport.onmessage / onclose / onerror に自分のハンドラを「代入」してくるため、
// それらを getter/setter で受け取り、内側のトランスポートのハンドラとして差し込んでいる。
// inherited*Handler: ラップ前から内側トランスポートに設定されていたハンドラ。上書きで消さないよう、
// 新しいハンドラと両方呼ぶように合成する（例: index.ts の SSE で設定する transport.onclose）。
export class PayloadFilteringTransport implements Transport {
  private readonly inheritedCloseHandler: Transport['onclose'];
  private readonly inheritedErrorHandler: Transport['onerror'];
  private closeHandler: Transport['onclose'];
  private errorHandler: Transport['onerror'];
  private messageHandler: Transport['onmessage'];

  constructor(private readonly transport: Transport) {
    this.inheritedCloseHandler = transport.onclose;
    this.inheritedErrorHandler = transport.onerror;
  }

  get sessionId(): string | undefined {
    return this.transport.sessionId;
  }

  get onclose(): (() => void) | undefined {
    return this.closeHandler;
  }

  set onclose(handler: (() => void) | undefined) {
    this.closeHandler = handler;
    this.transport.onclose =
      this.inheritedCloseHandler || handler
        ? () => {
            this.inheritedCloseHandler?.();
            handler?.();
          }
        : undefined;
  }

  get onerror(): ((error: Error) => void) | undefined {
    return this.errorHandler;
  }

  set onerror(handler: ((error: Error) => void) | undefined) {
    this.errorHandler = handler;
    this.transport.onerror =
      this.inheritedErrorHandler || handler
        ? (error) => {
            this.inheritedErrorHandler?.(error);
            handler?.(error);
          }
        : undefined;
  }

  get onmessage(): Transport['onmessage'] {
    return this.messageHandler;
  }

  // 【補足】受信メッセージを復号してから handler（SDK 側）に渡す。キー衝突で復号できなかった場合:
  //   - id 付きの要求（request）なら JSON-RPC の Invalid params（-32602）エラーを返信する。
  //   - 通知など id が無いものは onerror に報告するだけ。
  // どちらの場合も handler は呼ばず、そのメッセージは処理しない。
  // `void promise` は「Promise を意図的に待たない」ことを明示する書き方（lint 対策）。
  set onmessage(handler: Transport['onmessage']) {
    this.messageHandler = handler;
    this.transport.onmessage = handler
      ? <T extends JSONRPCMessage>(message: T, extra?: MessageExtraInfo) => {
          let decoded: T;
          try {
            decoded = decodePayloadMessage(message) as T;
          } catch (error) {
            if (!(error instanceof PayloadKeyCollisionError)) {
              throw error;
            }
            if ('method' in message && 'id' in message) {
              void this.transport
                .send(
                  {
                    jsonrpc: '2.0',
                    id: message.id,
                    error: { code: -32602, message: error.message },
                  },
                  { relatedRequestId: message.id },
                )
                .catch((sendError: Error) => {
                  this.transport.onerror?.(sendError);
                });
            } else {
              this.transport.onerror?.(error);
            }
            return;
          }
          handler(decoded, extra);
        }
      : undefined;
  }

  start(): Promise<void> {
    return this.transport.start();
  }

  // 【補足】送信方向はここで符号化する。start/close/setProtocolVersion は内側にそのまま委譲する。
  send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    return this.transport.send(encodePayloadMessage(message), options);
  }

  close(): Promise<void> {
    return this.transport.close();
  }

  setProtocolVersion(version: string): void {
    this.transport.setProtocolVersion?.(version);
  }
}
