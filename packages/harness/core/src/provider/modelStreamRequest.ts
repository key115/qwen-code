/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ModelRedactedThinkingBlock,
  ModelTextBlock,
  ModelThinkingBlock,
} from './event/modelCompleteEvent.js';
import type { ModelSelection } from './model/modelSelection.js';

// 【補足】このファイルの役割: LLM への 1 回の推論リクエスト（ModelStreamRequest）の、プロトコル非依存な型定義。
// メッセージ（system / user / assistant / tool）、ツール宣言、プロンプトキャッシュ指定などを表す。
// 各通信方式（OpenAI Chat Completions、Anthropic Messages、Responses API 等）への変換は
// transport 配下の実装（例: transport/impl/chat-completions-factory/request/chatCompletionsStreamReqFactory.ts）が行う。
// 呼び出しは ModelProvider.inference()（modelProvider.ts）に渡される。

/** 提示词缓存断点：缓存截止到所在块（含）的完整前缀。 （プロンプトキャッシュの区切り点。このブロック自身を含む、先頭からの全プレフィックスをキャッシュ対象にする） */
// 【補足】Anthropic の cache_control に相当。長いシステムプロンプトや履歴の先頭部分をサーバー側に
// キャッシュさせ、2 回目以降のリクエストの料金と遅延を下げる。
export interface ModelCacheControl {
  readonly type: 'ephemeral';
  /** 缓存存活时长（如 '5m'、'1h'）；缺省由服务端默认。 （キャッシュの有効期間（例 '5m'、'1h'）。未指定ならサーバー既定） */
  readonly ttl?: string;
}

/** 请求侧文本块：在响应文本块之上可标记缓存断点。 （リクエスト側のテキストブロック。応答側のテキストブロックに、キャッシュ区切り点の指定を追加したもの） */
export interface ModelStreamTextBlock extends ModelTextBlock {
  readonly cacheControl?: ModelCacheControl;
}

/** 请求中的图片块，支持内联 base64 数据或 URL 引用。 （リクエスト中の画像ブロック。base64 の埋め込みデータか URL 参照のどちらか） */
export interface ModelImageBlock {
  readonly type: 'image';
  readonly source:
    | {
        readonly type: 'base64';
        readonly mediaType: string;
        readonly data: string;
      }
    | {
        readonly type: 'url';
        readonly url: string;
      };
  readonly cacheControl?: ModelCacheControl;
}

/** 用户输入和工具结果共用的内容块，不包含思考或工具调用。 （ユーザー入力とツール結果で共通の内容ブロック。思考やツール呼び出しは含まない） */
export type ModelInputContentBlock = ModelStreamTextBlock | ModelImageBlock;

/** 系统内容只允许文本；数组保留文本块的顺序。 （システム内容はテキストのみ。配列の場合はテキストブロックの順序を保つ） */
export type ModelStreamSystemContent = string | readonly ModelStreamTextBlock[];

/** 用户内容允许文本和图片；字符串保留纯文本调用的兼容性。 （ユーザー内容はテキストと画像を許可。文字列形式は純テキスト呼び出しとの互換のため残している） */
export type ModelStreamUserContent = string | readonly ModelInputContentBlock[];

/** assistant 历史保留文本及思考回放数据，工具调用由 toolCalls 独立承载。 （assistant の履歴はテキストと思考の再送データを保持する。ツール呼び出しは toolCalls で別に持つ） */
export type ModelStreamAssistantContent =
  | string
  | ReadonlyArray<
      ModelStreamTextBlock | ModelThinkingBlock | ModelRedactedThinkingBlock
    >;

/** 工具结果允许文本和图片，调用归属由消息外层的 toolCallId 表达。 （ツール結果はテキストと画像を許可。どの呼び出しへの結果かはメッセージ外側の toolCallId で表す） */
export type ModelStreamToolResultContent =
  | string
  | readonly ModelInputContentBlock[];

/**
 * assistant 历史消息里的一次工具调用；arguments 是 JSON 文本原样承载，
 * 契约层不解析（响应侧 ModelToolUseBlock.input 是解析后的对象，回填历史时
 * 由调用方 JSON.stringify，两方向不对称是有意的）。
 *
 * 日本語
 * assistant の履歴メッセージに含まれる 1 回のツール呼び出し。arguments は JSON テキストのまま保持し、
 * この契約層では解析しない（応答側の ModelToolUseBlock.input は解析済みオブジェクトで、履歴に戻すときに
 * 呼び出し側が JSON.stringify する。両方向が非対称なのは意図的）。
 */
export interface ModelStreamToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
  /** Opaque provider data (Gemini thought signature) replayed with the call. （プロバイダー固有の不透明なデータ（Gemini の thought signature）。呼び出しと一緒に再送する） */
  readonly thoughtSignature?: string;
}

/** 系统提示消息。 （システムプロンプトのメッセージ） */
export interface ModelStreamSystemMessage {
  readonly role: 'system';
  readonly content: ModelStreamSystemContent;
}

/** 用户消息。 （ユーザーメッセージ） */
export interface ModelStreamUserMessage {
  readonly role: 'user';
  readonly content: ModelStreamUserContent;
}

/** assistant 消息；发起过工具调用时以 toolCalls 携带历史（协议映射为 tool_calls）。 （assistant メッセージ。ツール呼び出しをした場合は toolCalls に履歴を持つ（プロトコル上は tool_calls に変換）） */
export interface ModelStreamAssistantMessage {
  readonly role: 'assistant';
  readonly content: ModelStreamAssistantContent;
  readonly toolCalls?: readonly ModelStreamToolCall[];
}

/** 工具结果回填消息；协议上必须紧跟对应的 assistant tool_calls 消息。 （ツール結果を返すメッセージ。プロトコル上、対応する assistant の tool_calls メッセージの直後に置く必要がある） */
export interface ModelStreamToolResultMessage {
  readonly role: 'tool';
  /** 对应 assistant.toolCalls[] 里那次的 id，协议映射时回填 tool_call_id。 （assistant.toolCalls[] の該当呼び出しの id。プロトコル変換時に tool_call_id として埋める） */
  readonly toolCallId: string;
  readonly content: ModelStreamToolResultContent;
  /** 工具结果整体的缓存断点，与正文的字符串／数组形态无关。 （ツール結果全体に対するキャッシュ区切り点。本文が文字列か配列かには関係しない） */
  readonly cacheControl?: ModelCacheControl;
  /** 工具执行失败；content 为错误描述。 （ツール実行が失敗したことを示す。その場合 content はエラー説明） */
  readonly isError?: boolean;
}

// 【補足】role で種類を判別するユニオン型。会話履歴はこの配列として表現される。
export type ModelStreamMessage =
  | ModelStreamSystemMessage
  | ModelStreamUserMessage
  | ModelStreamAssistantMessage
  | ModelStreamToolResultMessage;

/** 协议无关的工具声明；parameters 是该工具入参的 JSON Schema。 （プロトコル非依存のツール宣言。parameters はそのツールの引数の JSON Schema） */
// 【補足】Tool Calling: LLM はこの宣言を見て、必要に応じて「このツールをこの引数で呼んで」と応答する。
export interface ModelStreamTool {
  readonly name: string;
  readonly description?: string;
  readonly parameters?: Readonly<Record<string, unknown>>;
}

/** 工具选择策略；具名形态表示强制调用某个工具。 （ツール選択方針。名前付きの形は特定ツールの呼び出しを強制する） */
// 【補足】'auto'=モデルに任せる、'none'=ツールを使わせない、'required'=必ずいずれかのツールを呼ばせる。
export type ModelToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | { readonly name: string };

/** 本次说什么：系统提示、对话历史与工具。 （今回何を送るか: システムプロンプト・会話履歴・ツール） */
export interface ModelPrompt {
  readonly messages: readonly ModelStreamMessage[];
  readonly tools?: readonly ModelStreamTool[];
  /** 工具选择策略；缺省 'auto' 语义由服务端默认。 （ツール選択方針。未指定時はサーバー既定（通常 'auto' 相当）） */
  readonly toolChoice?: ModelToolChoice;
}

// 【補足】実行制御。signal（AbortSignal）が中断されると、プロバイダーは通信を打ち切る。
export interface ModelExecutionControl {
  readonly signal?: AbortSignal;
}

/**
 * 一次推理调用的协议无关输入：select 的结果 + 本次对话内容 + 取消。
 *
 * 只承载协议无关的领域字段；协议映射由各 ModelTransport 实现。
 * 商业化字段（身份/路由/补丁/计费）由产品包的
 * QoderModelStreamRequest 扩展承载。
 *
 * 日本語
 * 1 回の推論呼び出しのプロトコル非依存な入力: select の結果 + 今回の会話内容 + キャンセル手段。
 *
 * プロトコル非依存なドメインのフィールドだけを持ち、プロトコルへの変換は各 ModelTransport が実装する。
 * 商用向けのフィールド（身元・ルーティング・パッチ・課金）は、製品パッケージ側の
 * QoderModelStreamRequest（qoder/qoderModelStreamRequest.ts）が拡張として持つ。
 */
export interface ModelStreamRequest {
  /** select 的结果，原样传入；config 不得再改写。 （select の結果をそのまま渡す。config をここで書き換えてはならない） */
  readonly resolution: ModelSelection;
  readonly prompt: ModelPrompt;
  readonly control?: ModelExecutionControl;
  /** 提示词缓存分组键：共享前缀的请求取同一值，供支持按键路由缓存的协议使用。 （プロンプトキャッシュのグループキー。共通プレフィックスを持つリクエストは同じ値にする。キー単位でキャッシュを振り分けられるプロトコル向け。例: Responses API の prompt_cache_key に変換される（responsesStreamReqFactory.ts）。Chat Completions では使われない） */
  readonly cacheKey?: string;
}
