/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Core input pipeline type definitions.
 *
 * Defines the data structures that flow through the unified input processing
 * pipeline shared by both TUI and SDK paths.
 *
 * 日本語
 * 入力パイプラインの中核となる型定義。
 * TUI（ターミナル UI）経路と SDK 経路の両方で共有される、統一入力処理パイプラインを
 * 流れるデータ構造を定義する。
 */

// 【補足】このファイルの役割: ユーザー入力が「キューに積まれる → 処理される → 会話履歴に追加される」
// までに使われる型をまとめて定義する。実行コードは持たない（型だけのファイル）。
// - QueuedCommand: TUI/SDK が作り、executor.ts の executeUserInput() に渡す「1 件の入力」
// - ProcessInputRequest / ProcessInputContext: processor.ts の processUserInput() への引数
// - ProcessInputResult: processUserInput() の戻り値（履歴に追加するメッセージ、API を呼ぶかどうか等）
// TypeScript の `type` / `interface` は Java の interface に近いが、実行時には消える（構造的型付け）。

import type { Message } from '../protocol/transcript/message.js';
import type { ModelStreamUserContent } from '../provider/modelStreamRequest.js';
import type {
  AttachmentToolUseContext,
  AttachmentExternalContext,
} from '../attachments/types.js';
import type { HookCoordinatorAdapter } from '../core/hook-coordinator-types.js';
import type { Config } from '../config/config.js';
import type { DirectSkillActivation } from '../skills/selectedSkillActivation.js';

// ============================================================================
// PastedContent — TUI clipboard paste tracking
// （TUI でのクリップボード貼り付けの追跡）
// ============================================================================

/**
 * Represents a single paste event captured in the TUI input buffer.
 *
 * - `type: 'text'` — large text pastes collapsed to `[Pasted text #N: M lines]`
 * - `type: 'image'` — clipboard/drag-drop images collapsed to `[Image #N]`;
 *   local-path images may defer base64 materialization until submission
 *
 * Only `type: 'image'` entries participate in the orphan-cleanup logic;
 * text content is eagerly expanded by `expandPastedTextRefs()` before submission.
 *
 * 日本語
 * TUI の入力バッファで捕捉された 1 回分の貼り付け（paste）イベントを表す。
 *
 * - `type: 'text'` — 大きなテキストの貼り付けは `[Pasted text #N: M lines]` に折りたたまれる
 * - `type: 'image'` — クリップボードやドラッグ＆ドロップの画像は `[Image #N]` に折りたたまれる。
 *   ローカルパスの画像は、base64 への実体化（materialization）を送信時まで遅らせることがある
 *
 * 孤立画像の掃除（orphan-cleanup）ロジックに関わるのは `type: 'image'` のエントリだけ。
 * テキストは送信前に `expandPastedTextRefs()` で先に（eager に）展開される。
 *
 * 【補足】「孤立画像」とは、ユーザーが入力欄から `[Image #N]` の文字列を消したのに
 * pastedContents にデータだけ残っている画像のこと。text-expander.ts の filterOrphanedImages() で除外され、
 * 消したはずの画像がモデルに送られるのを防ぐ。
 */
export type PastedContent = {
  /** Monotonically increasing ID; source of the `[Image #N]` / `[Pasted text #N]` placeholder. */
  // 単調増加する ID。`[Image #N]` / `[Pasted text #N]` プレースホルダーの N になる。
  id: number;
  type: 'text' | 'image';
  /**
   * text → raw text; image → base64-encoded binary data.
   *
   * A local image may temporarily use an empty string while `sourcePath`
   * points at the bytes to materialize during submission.
   *
   * 日本語
   * text なら生のテキスト、image なら base64 エンコードしたバイナリデータ。
   * ローカル画像は一時的に空文字列のことがあり、その間は `sourcePath` が送信時に読み込む
   * ファイルを指している（image-pipeline.ts の materializePastedContents() で中身が埋められる）。
   */
  content: string;
  /** Image MIME type, e.g. `'image/png'`. Only set when `type === 'image'`. */
  // 画像の MIME タイプ（例: `'image/png'`）。`type === 'image'` のときだけ設定される。
  mediaType?: string;
  /** Display filename shown in the UI. Defaults to `'Pasted image'`. */
  // UI に表示するファイル名。既定は `'Pasted image'`。
  filename?: string;
  /** Resize metadata populated when an image is prepared for the API. */
  // 画像を API 向けに準備（リサイズ）したときに設定される寸法情報。元サイズと縮小後サイズを持つ。
  dimensions?: {
    originalWidth?: number;
    originalHeight?: number;
    displayWidth?: number;
    displayHeight?: number;
  };
  /**
   * The image content has already passed API media-limit normalization.
   * Submission can upload it directly without a second decode/resize pass.
   *
   * 日本語
   * 画像がすでに API のメディア制限（サイズ等）に合わせて正規化済みであることを示す。
   * 送信時に再度デコード・リサイズせず、そのままアップロードできる。
   */
  isImageContentPrepared?: boolean;
  /**
   * Stable identity for one deferred local-image preparation.
   *
   * This prevents a background task from writing into a later input after the
   * numeric paste ID has been cleared and reused. It is internal bookkeeping
   * and has no effect on the API payload.
   *
   * 日本語
   * 遅延実行されるローカル画像の準備処理 1 回分を識別する安定した ID。
   * 数値の貼り付け ID はクリアされると再利用されるため、バックグラウンド処理が後から別の入力に
   * 結果を書き込んでしまうのを防ぐ。内部管理用であり、API に送るデータには影響しない。
   */
  preparationId?: string;
  /**
   * Original file path for drag-and-drop images.
   * Included in the image metadata message sent to the model.
   *
   * 日本語
   * ドラッグ＆ドロップされた画像の元ファイルパス。
   * モデルに送る画像メタデータメッセージ（image-pipeline.ts の addImageMetadataMessage()）に含まれる。
   */
  sourcePath?: string;
};

// ============================================================================
// CommandMode — how the input should be interpreted
// （入力をどう解釈するか）
// ============================================================================

// 【補足】文字列リテラルのユニオン型（union type）。Java の enum に近いが、実体は単なる文字列で、
// 列挙した値以外を代入するとコンパイルエラーになる。

export type CommandMode =
  | 'prompt' // Normal LLM prompt (default) （通常の LLM へのプロンプト。既定）
  | 'bash' // Execute as shell command （シェルコマンドとして実行）
  | 'task-notification' // Internal task lifecycle message （内部のタスクのライフサイクル通知）
  | 'orphaned-permission'; // Leftover permission prompt （取り残された権限確認プロンプト）

// ============================================================================
// QueuePriority
// （キュー内の優先度）
// ============================================================================

// 【補足】'now' = 実行中のターンに割り込む、'next' = 次に処理、'later' = 後回し、という意味合い【推測】。

export type QueuePriority = 'now' | 'next' | 'later';

/** A skill explicitly selected by the user for one input turn. */
// 1 回の入力ターンに対してユーザーが明示的に選んだスキル（skill）。name がスキル名、arguments がその引数。
export interface SelectedSkillInput {
  name: string;
  arguments?: string;
}

// ============================================================================
// MessageOrigin — tracks where a queued command originated
// （キューに積まれたコマンドの送信元を記録する）
// ============================================================================

// 【補足】`kind` で種類を見分ける「判別可能なユニオン（discriminated union）」。
// Java ならサブクラス + instanceof で分岐する所を、TypeScript では `origin.kind === 'peer'` と
// 比較すると、そのブロック内で peer 用のフィールド（from 等）に型安全にアクセスできる。
// - human: 人間のユーザー入力 / task-notification: 内部タスクの通知 / coordinator: コーディネーター
// - peer: 別エージェント（チームメイトや別セッション）からのメッセージ / bridge: ブリッジ経由
// origin-content-wrapping.ts はこの値を見て、モデルに渡すテキストを送信元タグでラップする。

export type MessageOrigin =
  | { kind: 'human' }
  | { kind: 'task-notification' }
  | { kind: 'coordinator' }
  | {
      kind: 'peer';
      /** Reply handle: a teammate name in-process, a `uds:` address for a peer session. */
      // 返信先。同一プロセス内ならチームメイト名、別セッションなら `uds:`（Unix ドメインソケット）アドレス。
      from: string;
      senderTaskId?: string;
      name?: string;
      body?: string;
      /** Set only for messages that arrived over the cross-session transport. */
      // セッション間の通信路（transport）経由で届いたメッセージにだけ設定される。
      transport?: 'uds';
      /** Sender's message id, echoed back on delivery receipts. */
      // 送信側のメッセージ ID。配信確認（delivery receipt）でそのまま送り返される。
      msgId?: string;
      /** Permission-mode class the sender declared, used for inbound parity. */
      // 送信側が申告した権限モードの区分。受信側で権限の扱いを揃える（parity）ために使う。
      fromMode?: 'bypass' | 'prompting';
      /** Addresses this message already traversed; guards against relay loops. */
      // このメッセージが既に経由したアドレスの一覧。中継がループするのを防ぐ。
      hopChain?: string[];
      /**
       * Files that arrived with this message and were copied into this session.
       *
       * A count rather than the paths: the surfaces that read this disclose
       * *that* files arrived, and `body` deliberately excludes the `@"path"`
       * prefix the model reads, so naming them here would put absolute paths in
       * front of the user as though the peer had typed them.
       *
       * 日本語
       * このメッセージと一緒に届き、このセッションにコピーされたファイルの数。
       * パスではなく件数にしている理由: これを読む画面は「ファイルが届いた」ことだけを示す。
       * また `body` はモデルが読む `@"path"` 接頭辞を意図的に除いているので、ここでパスを出すと、
       * 相手が絶対パスを入力したかのようにユーザーに見えてしまう。
       */
      attachmentCount?: number;
      /** Sender presented this session's descendant token. Provenance, not auth. */
      // 送信側がこのセッションの子孫トークンを提示した（自分自身が送ったもの）。出所の情報であり、認証ではない。
      selfSent?: boolean;
      /**
       * Whether `from` named a session in the local registry when the message
       * arrived. A snapshot, and not evidence of identity: the registry is
       * written by ordinary processes of this user. Absent on messages from
       * builds that predate it, which is not the same as `false`.
       *
       * 日本語
       * メッセージ到着時に、`from` がローカルのセッション登録簿（registry）にあるセッションを指していたか。
       * 到着時点のスナップショットであり、本人確認の証拠ではない（登録簿はこのユーザーの普通のプロセスが
       * 書き込めるため）。この項目を持たない古いビルドからのメッセージでは未設定であり、それは `false` とは別。
       */
      knownPeer?: boolean;
    }
  | { kind: 'bridge'; sessionId?: string };

// ============================================================================
// QueuedCommand — unit of work in the InputQueue
// （InputQueue における作業単位）
// ============================================================================

/**
 * A single unit of user input ready for processing.
 *
 * Built by the TUI or SDK session runner and fed into `executeUserInput()`.
 * The first command in a batch carries `pastedContents`; subsequent commands
 * skip attachment extraction (`skipAttachments: true`).
 *
 * 日本語
 * 処理待ちのユーザー入力 1 件。
 *
 * TUI または SDK のセッションランナーが作成し、`executeUserInput()` に渡す。
 * バッチ（同時に処理される複数コマンド）の先頭コマンドだけが `pastedContents` を持ち、
 * 2 件目以降は添付（attachment）の抽出をスキップする（`skipAttachments: true`）。
 */
export interface QueuedCommand {
  /**
   * The user's input after text-placeholder expansion.
   * 使用标准用户内容，包含纯文本或只读文本／图片块。
   *
   * 日本語
   * テキストのプレースホルダー展開後のユーザー入力。
   * （中国語部分の訳）標準のユーザーコンテンツを使い、プレーンテキストか、読み取り専用のテキスト／画像ブロックを含む。
   */
  prompt: ModelStreamUserContent;
  /** UI-only preview for internal peer messages; never included in model content. */
  // 内部のピアメッセージ用の UI 専用プレビュー。モデルに送る内容には含まれない。
  displaySummary?: string;
  /** UI-only teammate color; never included in model content. */
  // UI 専用のチームメイト表示色。モデルに送る内容には含まれない。
  displayColor?: string;

  /**
   * The original input *before* `[Pasted text #N]` expansion.
   * Used for ultraplan keyword detection so large pasted blobs don't trigger it.
   *
   * 日本語
   * `[Pasted text #N]` を展開する *前* の元入力。
   * ultraplan キーワードの検出に使う。展開後のテキストで検出すると、大量に貼り付けた文章の中に
   * たまたまキーワードがあるだけで誤って発動してしまうため。
   */
  preExpansionPrompt?: string;

  /** Local-TUI choice to ignore an UltraCode keyword for this prompt only. */
  // ローカル TUI で「このプロンプトに限り UltraCode キーワードを無視する」とユーザーが選んだ場合に true。
  suppressWorkflowKeyword?: boolean;

  /** How to interpret the input. Defaults to `'prompt'`. */
  // 入力の解釈方法。既定は `'prompt'`。
  commandMode: CommandMode;

  /** Execution priority when multiple commands are queued. */
  // 複数コマンドがキューにあるときの実行優先度。
  priority?: QueuePriority;

  /** Stable ID for deduplication (e.g. SDK UUID). */
  // 重複排除用の安定した ID（例: SDK から渡される UUID）。
  uuid?: string;

  /**
   * Process-local queue identity used by the producer to recover private
   * command metadata. This value must not be exposed as a user message UUID.
   *
   * 日本語
   * プロセス内だけで有効なキュー上の ID。生成側が非公開のコマンドメタデータを後で引き当てるために使う。
   * ユーザーメッセージの UUID として外部に出してはならない。
   */
  queueId?: string;

  /**
   * When false, persist the command as user transcript context without
   * triggering or steering an assistant turn.
   *
   * 日本語
   * false の場合、コマンドをユーザーのトランスクリプト（会話記録）上の文脈として保存するだけで、
   * アシスタントのターンを開始したり、実行中のターンに割り込んで方向修正（steering）したりしない。
   */
  shouldQuery?: boolean;

  /**
   * Clipboard image pastes captured in the TUI.
   * Only present on the *first* command in a batch; `undefined` for SDK path.
   *
   * 日本語
   * TUI で捕捉したクリップボード画像の貼り付け。キーは貼り付け ID。
   * バッチの *先頭* コマンドにだけ存在し、SDK 経路では `undefined`。
   * 【補足】`Record<number, PastedContent>` は Java の `Map<Integer, PastedContent>` に相当する
   * プレーンなオブジェクトの型。
   */
  pastedContents?: Record<number, PastedContent>;

  /**
   * When `true`, a leading `/` is treated as plain text rather than a slash command.
   * Set by the bridge/SDK when the producer has already resolved slash intent.
   *
   * 日本語
   * `true` の場合、先頭の `/` をスラッシュコマンドではなく普通のテキストとして扱う。
   * 送信側がすでにスラッシュコマンドかどうかを判断済みのときに、ブリッジ/SDK が設定する。
   */
  skipSlashCommands?: boolean;

  /** Skills to activate as direct user intent while this command is processed. */
  // このコマンドの処理中に、ユーザーの直接の意思として有効化するスキル。
  selectedSkills?: readonly SelectedSkillInput[];

  /**
   * Combined with `skipSlashCommands`: allows known-safe slash commands through
   * even in bridge mode (e.g. `/compact`, `/clear`).
   *
   * 日本語
   * `skipSlashCommands` と組み合わせて使う。ブリッジモードでも、安全と分かっている
   * スラッシュコマンド（例: `/compact`, `/clear`）だけは通す。
   */
  bridgeOrigin?: boolean;

  /** When `true`, the resulting `UserMessage` is model-visible but not shown to the user. */
  // `true` なら、生成される `UserMessage` はモデルには見えるがユーザーには表示されない（メタメッセージ）。
  isMeta?: boolean;
  /**
   * Meta text the host wrote to relay a decision the user made in host UI,
   * such as approving denied commands in /permissions. Auto-mode review reads
   * it as the user's own words, unlike other meta text.
   *
   * 日本語
   * ホスト側 UI でユーザーが下した判断（例: /permissions で拒否されたコマンドを承認した）を伝えるために
   * ホストが書いたメタテキスト。他のメタテキストと違い、自動モードのレビューはこれを
   * ユーザー本人の言葉として扱う。
   */
  isUserDecision?: boolean;
  /** When `true`, the resulting `UserMessage` is only shown in transcript-style views. */
  // `true` なら、生成される `UserMessage` はトランスクリプト形式の表示でだけ見える。
  isVisibleInTranscriptOnly?: boolean;

  /** Source annotation stamped onto resulting `UserMessage.origin`. */
  // 生成される `UserMessage.origin` に書き込まれる送信元情報。
  origin?: MessageOrigin;

  /** Route this command to a specific sub-agent. */
  // このコマンドを特定のサブエージェントに送る場合のエージェント ID。
  targetAgentId?: string;

  /** Session that owns an internally generated task notification. */
  // 内部で生成されたタスク通知を所有するセッションの ID。
  sessionId?: string;

  /** Internal attribution for a background result that starts a new main query. */
  // バックグラウンド処理の結果が新しいメインのクエリを開始するときの、内部的な帰属情報。
  backgroundWakeBusinessId?: string;
  /** Internal notification bookkeeping, never included in model content. */
  // 通知の内部管理用。モデルに送る内容には含まれない。
  continuationId?: string;

  /**
   * Per-turn identity snapshot inherited by internally generated commands such
   * as background task notifications. Never read from the latest turn.
   *
   * 日本語
   * バックグラウンドタスクの通知など、内部生成されるコマンドが引き継ぐターン単位の識別情報スナップショット。
   * 最新ターンの値から読み直すことはしない（生成元ターンの値を保つ）。
   */
  customContext?: Readonly<Record<string, string>>;

  /** Source UUID for agent-to-agent messaging. */
  // エージェント間メッセージングにおける送信元 UUID。
  source_uuid?: string;

  /** When true, the Stop hook receives stop_hook_active=true to prevent recursion. */
  // true なら Stop フックに stop_hook_active=true を渡す。Stop フック起因の入力が再び Stop フックを
  // 呼び続ける再帰（無限ループ）を防ぐため。
  stopHookActive?: boolean;
}

// ============================================================================
// ProcessInputRequest — single-command input to processUserInput()
// （processUserInput() に渡す 1 コマンド分の入力）
// ============================================================================

/**
 * All inputs required by a single `processUserInput()` invocation.
 *
 * 日本語
 * `processUserInput()` を 1 回呼び出すのに必要な入力一式。
 * 【補足】executor.ts が QueuedCommand からこの形に詰め替えて processUserInput() に渡す。
 */
export interface ProcessInputRequest {
  /**
   * Expanded user input.
   * - `string`: text-only TUI input or SDK plain-text message
   * - 标准只读输入块：SDK 或远端的多模态输入
   *
   * 日本語
   * 展開済みのユーザー入力。
   * - `string`: テキストだけの TUI 入力、または SDK のプレーンテキストメッセージ
   * - （中国語部分の訳）標準の読み取り専用入力ブロック: SDK やリモートからのマルチモーダル（画像等を含む）入力
   */
  input: ModelStreamUserContent;

  /** Pre-expansion value; used for ultraplan keyword detection. */
  // 展開前の入力値。ultraplan キーワードの検出に使う。
  preExpansionInput?: string;

  /** Local-TUI choice to ignore an UltraCode keyword for this prompt only. */
  // ローカル TUI で「このプロンプトに限り UltraCode キーワードを無視する」と選んだ場合に true。
  suppressWorkflowKeyword?: boolean;

  /** How to interpret the input. */
  // 入力の解釈方法。
  commandMode: CommandMode;

  /**
   * Image pastes from the TUI clipboard.
   * Only present on the first command per batch.
   *
   * 日本語
   * TUI のクリップボードからの画像貼り付け。バッチごとに先頭コマンドにだけ存在する。
   */
  pastedContents?: Record<number, PastedContent>;

  /** Per-message UUID for deduplication and transcript linking. */
  // メッセージごとの UUID。重複排除とトランスクリプト上の関連付けに使う。
  uuid?: string;

  /** Per-prompt ID shared with the agent loop lifecycle hooks. */
  // プロンプトごとの ID。エージェントループのライフサイクルフックと共有される。
  promptId?: string;

  /** Entry-allocated request-set ID passed to UserPromptSubmit. */
  // 入口で割り当てられたリクエストセット ID。UserPromptSubmit フックに渡される。
  requestSetId?: string;

  /** Produce a model-visible-only message. */
  // モデルにだけ見えるメッセージを生成する。
  isMeta?: boolean;
  /** Produce a transcript-only message that stays hidden in the default live view. */
  // 通常のライブ表示では隠れ、トランスクリプト表示でだけ見えるメッセージを生成する。
  isVisibleInTranscriptOnly?: boolean;

  /**
   * Skip `getAttachmentMessages()` entirely.
   * Set to `true` for the 2nd+ command in a batch to avoid duplicate injection.
   *
   * 日本語
   * `getAttachmentMessages()`（添付メッセージの収集）を丸ごとスキップする。
   * バッチの 2 件目以降で `true` にし、同じ添付が重複して注入されるのを防ぐ。
   */
  skipAttachments?: boolean;

  /** Treat leading `/` as plain text. */
  // 先頭の `/` を普通のテキストとして扱う。
  skipSlashCommands?: boolean;

  /** Skills explicitly selected by the user for this input turn. */
  // この入力ターンでユーザーが明示的に選択したスキル。
  selectedSkills?: readonly SelectedSkillInput[];

  /** Bridge safety gate: allow only known-safe slash commands through. */
  // ブリッジ用の安全ゲート。安全と分かっているスラッシュコマンドだけを通す。
  bridgeOrigin?: boolean;

  /** Diagnostic tag to identify where this request originated. */
  // このリクエストの発生元を識別するための診断用タグ。
  querySource?: string;
}

// ============================================================================
// ProcessInputResult — output from processUserInput()
// （processUserInput() の出力）
// ============================================================================

/**
 * The result of processing a single user input through the 6-stage pipeline.
 *
 * 日本語
 * 1 件のユーザー入力を 6 段階のパイプラインで処理した結果。
 * 【補足】6 段階の中身は processor.ts の processUserInput() を参照。
 */
export interface ProcessInputResult {
  /**
   * Messages ready to be appended to the conversation history.
   * May include `UserMessage`, `SystemMessage`, `AttachmentMessage`, etc.
   *
   * 日本語
   * 会話履歴に追加する準備ができたメッセージ群。
   * `UserMessage`、`SystemMessage`、`AttachmentMessage` などを含みうる。
   */
  messages: Message[];

  /** Whether to proceed with an API call (`query()`). False for local commands. */
  // API 呼び出し（`query()`）に進むかどうか。ローカルで完結するコマンドでは false。
  shouldQuery: boolean;

  /** Prompt slash-command invocation that produced this model query. */
  // このモデルクエリを生み出した、プロンプト型スラッシュコマンドの呼び出し ID。
  commandInvocationId?: string;

  /**
   * Expanded slash-command text used for attachment and JIT context discovery.
   * This is explicit because transcript message order and visibility do not
   * identify which message contains the model-facing expansion.
   *
   * 日本語
   * 添付や JIT（必要時に読み込む）コンテキストの探索に使う、展開後のスラッシュコマンドのテキスト。
   * トランスクリプト上のメッセージの順序や表示/非表示からは、どのメッセージがモデル向けの展開結果を
   * 含むか判別できないため、明示的にここで渡す。
   */
  attachmentInput?: string;

  /** Optional tool allowlist from slash commands (e.g. `/edit`). */
  // スラッシュコマンド（例: `/edit`）が指定する、使用を許可するツールの一覧（任意）。
  allowedTools?: string[];

  /** Model override from slash commands (e.g. `/model`). */
  // スラッシュコマンド（例: `/model`）によるモデルの上書き指定。
  model?: string;

  /** Effort level override from slash commands (e.g. `/ultrathink`). */
  // スラッシュコマンド（例: `/ultrathink`）による推論の労力（effort）レベルの上書き指定。
  effort?: string;

  /**
   * Direct output text for local commands that complete without an agent query.
   * Used by headless/SDK callers when `shouldQuery` is false.
   *
   * 日本語
   * エージェントのクエリを行わずに完了するローカルコマンドの、直接の出力テキスト。
   * `shouldQuery` が false のとき、ヘッドレス/SDK の呼び出し側が使う。
   */
  resultText?: string;

  /**
   * Marks `resultText` as an error while keeping the result on the direct-output
   * channel. This is used for pre-query failures that should be rendered like
   * other local command output instead of a generic agent-loop exception.
   *
   * 日本語
   * 結果は直接出力チャネルのまま、`resultText` がエラーであることを示す。
   * クエリ前に起きた失敗を、一般的なエージェントループの例外ではなく、
   * 他のローカルコマンド出力と同じように表示したい場合に使う。
   */
  resultIsError?: boolean;

  /** Stable machine-readable reason for a direct pre-query error result. */
  // クエリ前に直接返すエラー結果の理由（機械可読で、値が変わらない識別子）。
  terminalReason?: string;

  /** Stable error code exposed as `error_code` in SDK result messages. */
  // SDK の結果メッセージで `error_code` として公開される安定したエラーコード。
  errorCode?: number | string;

  /**
   * Set when a before-prompt hook stopped the turn with `continue:false`.
   * `shouldQuery` is false in that case; the turn must not be reported as a
   * successfully completed empty answer.
   *
   * 日本語
   * プロンプト前のフックが `continue:false` でターンを止めたときに設定される。
   * その場合 `shouldQuery` は false だが、「空の回答で正常完了した」と報告してはならない。
   */
  hookStop?: { stopReason?: string };

  /** Successful direct Skill activations produced while processing this input. */
  // この入力の処理中に成功した、スキルの直接有効化の一覧。
  skillActivations?: DirectSkillActivation[];

  /**
   * If set, display (or enqueue if `submitNextInput` is true) this text
   * as the next prompt after the current command completes.
   *
   * 日本語
   * 設定されていれば、現在のコマンド完了後に次のプロンプトとしてこのテキストを表示する
   * （`submitNextInput` が true ならキューに積んで自動送信する）。
   */
  nextInput?: string;
  submitNextInput?: boolean;
}

// ============================================================================
// ProcessInputContext — dependency injection for processUserInput()
// （processUserInput() への依存性注入）
// ============================================================================

/**
 * Long-lived dependencies injected into every `processUserInput()` call.
 *
 * Constructed once per session and passed down through `executeUserInput()`.
 *
 * 日本語
 * `processUserInput()` の呼び出しごとに注入される、長寿命の依存オブジェクト群。
 * セッションごとに 1 回作られ、`executeUserInput()` を通して渡される。
 * 【補足】DI コンテナは使わず、必要なものを 1 つのオブジェクトにまとめて引数で渡す方式（手動 DI）。
 */
export interface ProcessInputContext {
  // 【補足】リクエスト準備にかかった時間の計測用。`import('...').Type` は型だけをその場で読み込む記法。
  requestPreparationTiming?: import('../model-request/preparation-timing.js').RequestPreparationTiming;
  businessId?: string;
  /** Private attribution for the UserPromptSubmit executed during preprocessing. */
  // 前処理中に実行される UserPromptSubmit フック向けの非公開の帰属情報。
  conversationFeatures?: Readonly<Record<string, unknown>>;
  /** Mutable inter-turn attachment state (file cache, memory hashes, etc.). */
  // ターンをまたいで更新される添付の状態（ファイルキャッシュ、メモリのハッシュなど）。
  attachmentCtx: AttachmentToolUseContext;

  /** Application configuration (permission mode, model, etc.). */
  // アプリケーション設定（権限モード、モデルなど）。
  config: Config;

  /** Before/after hook lifecycle adapter. */
  // 処理前後のフック（hook）のライフサイクルを扱うアダプター。
  hookCoordinator: HookCoordinatorAdapter;

  /** Active session ID (used for image storage paths). */
  // 現在のセッション ID（画像の保存先パスに使う）。
  sessionId: string;

  /** Current working directory. */
  // 現在の作業ディレクトリ。
  cwd: string;

  /** Abort signal for the active user turn. */
  // 実行中のユーザーターンを中断するための中断シグナル（AbortSignal）。
  signal?: AbortSignal;

  /** Whether this input is the first user turn in the current session. */
  // この入力が現セッションで最初のユーザーターンかどうか。
  isInitialTurn?: boolean;

  /**
   * Current conversation history snapshot.
   * Read-only; new messages are appended via the result, not mutated here.
   *
   * 日本語
   * 現在の会話履歴のスナップショット。読み取り専用で、新しいメッセージはここを書き換えるのではなく、
   * 戻り値（ProcessInputResult.messages）を通して追加される。
   */
  messages: Message[];

  /** External system references (memory manager, plan mode, MCP, etc.). */
  // 外部システムへの参照（メモリマネージャー、プランモード、MCP など）。
  externalContext?: AttachmentExternalContext;

  /**
   * Callback to render a React component in the TUI tool panel.
   * Undefined in the SDK path (no UI).
   *
   * 日本語
   * TUI のツールパネルに React コンポーネントを描画するためのコールバック。
   * SDK 経路では UI がないので undefined。
   */
  setToolJSX?: (jsx: unknown) => void;
}
