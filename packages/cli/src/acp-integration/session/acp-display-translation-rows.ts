/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP クライアント（デスクトップアプリ等）が「この行を翻訳して表示して」と
// 依頼してきた行テキスト（AssistantMessage / Thinking）が、本当にこのセッション自身のモデル出力かを
// 判定する「認可（authorization）」を担う。表示翻訳 Mod（services/display-translation-mod.ts）は
// テキストを翻訳用モデルへ送るため、クライアントが任意の文字列を送り込んで翻訳モデルを
// 勝手に使ったり、他の出所の文字列を流し込んだりできないようにするのが目的【推測: 設計意図】。
// 判定に使う情報:
//   1. live: ライブで観測・完了した表示行のハッシュ（observe / settleAttempt / rememberCompleted）。
//   2. 永続化済みトランスクリプト（ChatRecordingService）から再構成したアシスタント行のハッシュ。
// 行テキストそのものは保持せず、SHA-256 ハッシュ（rowKey）だけを Map に保持する。
// 生成・利用元: acp-mod-session.ts の AcpModSession（表示翻訳が有効なときだけ生成）。
// Session.ts がモデル出力の観測・巻き戻し（rewind）時に AcpModSession 経由で各メソッドを呼ぶ。
import { createHash } from 'node:crypto';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { ModRenderSite } from '@qwen-code/qwen-code-core/mods/render-tree.js';
import { MOD_MAX_BYTES } from '@qwen-code/qwen-code-core/mods/types.js';
import type { ChatRecordingService } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { MAX_SNAPSHOTS } from '@qwen-code/qwen-code-core/services/file-history-limits.js';
import { splitInsightSegments } from '@qwen-code/qwen-code-core/utils/insight-segments.js';
import type { ModRowAuthorization } from '../../services/mod-rows.js';

// Match the Web Shell's default live transcript window for non-recorded chats.
// 記録されないチャットについて、Web Shell の既定のライブトランスクリプト保持件数に合わせる。
// 【補足】rowTextLimit は 1 行として扱う最大長（Mod へ渡せる最大バイト数の半分）。超える行は翻訳対象外。
const liveRowLimit = 50_000;
const rowTextLimit = MOD_MAX_BYTES / 2;

// 【補足】行の識別キー。描画箇所（component）とテキストを SHA-256 でハッシュ化する。
// 同じ文字列でも AssistantMessage と Thinking では別キーになる。
function rowKey(component: ModRenderSite, text: string): string {
  return createHash('sha256')
    .update(component)
    .update(text, 'utf16le')
    .digest('hex');
}

// 【補足】1 つのテキストからクライアントが「行」として描画し得る文字列をすべて列挙するジェネレーター
// （`function*` と `yield`。Java の Iterator を簡潔に書ける構文）。Thinking は末尾の空白を除いた形、
// AssistantMessage は全文に加え、インサイト（insight）区切りで分割されたテキスト片も 1 行ずつ返す。
function* displayedRows(
  component: ModRenderSite,
  text: string,
): Iterable<string> {
  yield component === 'Thinking' ? text.trimEnd() : text;
  if (component === 'AssistantMessage') {
    for (const segment of splitInsightSegments(text) ?? [])
      if (segment.kind === 'text') yield segment.text;
  }
}

/** Only session-owned output may be sent to the display translation model. （表示翻訳モデルへ送ってよいのは、このセッション自身の出力だけ） */
// 【補足】主なフィールド:
// - sessionId / recorder / branch: 現在のセッション・記録サービス・分岐世代。どれかが変わったら
//   currentRecorder() が全状態をリセットする（/clear やブランチ切り替えで古い行を認可しないため）。
// - generation: 世代ごとの AbortController。リセット・巻き戻し時に abort し、実行中の認可・翻訳を無効化する。
// - pending: 現在ストリーミング中の 1 行分（attempt = モデル応答の試行を表すオブジェクトを WeakRef で弱参照）。
// - sequence: 単調増加の通し番号。live / rootToolIds / checkpoints の値に使い、巻き戻し時の境界判定に使う。
// - checkpoints: promptId → その時点の sequence。rewindLiveRows で「この時点以降の行」を消すための印。
// - persisted: 永続トランスクリプトから計算した行キー集合のキャッシュ（カーソル単位）。
export class AcpDisplayTranslationRows {
  private sessionId?: string;
  private recorder?: ChatRecordingService;
  private branch?: number;
  private generation = new AbortController();
  private pending?: {
    attempt: WeakRef<object>;
    component: ModRenderSite;
    text: string;
    oversized: boolean;
  };
  private sequence = 0;
  private readonly live = new Map<string, number>();
  private readonly rootToolIds = new Map<string, number>();
  private readonly checkpoints = new Map<string, number>();
  private persisted?: { cursor: string; rows: Promise<Set<string>> };

  constructor(private readonly config: Config) {}

  private currentRecorder(): ChatRecordingService | undefined {
    const sessionId = this.config.getSessionId();
    const recorder = this.config.getChatRecordingService();
    const branch = recorder?.getBranchGeneration();
    if (
      this.sessionId !== sessionId ||
      this.recorder !== recorder ||
      this.branch !== branch
    ) {
      this.sessionId = sessionId;
      this.recorder = recorder;
      this.branch = branch;
      this.sequence = 0;
      this.live.clear();
      this.rootToolIds.clear();
      this.checkpoints.clear();
      this.invalidateGeneration();
    }
    return recorder;
  }

  // 【補足】新しい世代の AbortController に差し替え、保留中の行と永続キャッシュを捨ててから旧世代を abort する。
  // authorize() が返した認可の isCurrent() は以後 false になり、signal も中断される。
  private invalidateGeneration(): void {
    const previous = this.generation;
    this.generation = new AbortController();
    this.pending = undefined;
    this.persisted = undefined;
    previous.abort();
  }

  // 【補足】プロンプト開始時の位置を記録する（Session.ts が AcpModSession.recordLiveTranslationCheckpoint
  // 経由で呼ぶ）。保持数は MAX_SNAPSHOTS（ファイル履歴のスナップショット上限）までで、超えたら最古を消す。
  // Map は挿入順を保つので `keys().next().value` が最古のキー。末尾の `!` は「null/undefined ではない」
  // とコンパイラに伝える非 null アサーション。
  recordLiveCheckpoint(promptId: string): void {
    this.currentRecorder();
    this.checkpoints.set(promptId, ++this.sequence);
    if (this.checkpoints.size > MAX_SNAPSHOTS)
      this.checkpoints.delete(this.checkpoints.keys().next().value!);
  }

  // 【補足】会話の巻き戻し（rewind）時に、指定プロンプト以降に記録した行を認可対象から外す。
  // Session.ts の巻き戻し処理で、記録サービス（recorder）が無い場合にだけ呼ばれる
  // （記録がある場合は永続トランスクリプトの分岐世代の変化でリセットされる）。
  rewindLiveRows(promptId: string): void {
    this.currentRecorder();
    // Without a checkpoint there is no reliable retained prefix.
    // チェックポイントが無ければ、確実に残せる先頭部分は無い（その場合 cutoff=0 で全件消す）。
    const cutoff = this.checkpoints.get(promptId) ?? 0;
    for (const entries of [this.live, this.rootToolIds, this.checkpoints]) {
      for (const [key, position] of entries) {
        if (position >= cutoff) entries.delete(key);
      }
    }
    this.invalidateGeneration();
  }

  // 【補足】ストリーミング中のモデル出力チャンクを観測し、同じ試行（attempt）・同じ種類の間は
  // pending.text に連結していく。rowTextLimit を超えたら oversized として以降を捨てる（認可対象にしない）。
  // 種類（本文 ↔ 思考）が切り替わったら、前の行を完了扱いで確定してから新しい行を始める。
  // 呼び出し元: Session.ts（AcpModSession.observeModelText 経由）。
  observe(text: string, component: ModRenderSite, attempt: object): void {
    this.currentRecorder();
    const pending = this.pending;
    if (pending?.attempt.deref() === attempt) {
      if (pending.component === component) {
        if (!pending.oversized) {
          const remaining = rowTextLimit - pending.text.length;
          pending.text += text.slice(0, remaining);
          pending.oversized = text.length > remaining;
        }
        return;
      }
      // The Web Shell closes the preceding row when a different kind starts.
      // Web Shell は別の種類の行が始まると直前の行を閉じる（それに合わせて確定させる）。
      this.settleAttempt(attempt, true);
    }
    this.pending = {
      attempt: new WeakRef(attempt),
      component,
      text: text.slice(0, rowTextLimit),
      oversized: text.length > rowTextLimit,
    };
  }

  // 【補足】試行（attempt）の終了時に保留行を確定する。completed=false（失敗・中断・リトライ）なら
  // その行は認可対象に加えずに捨てる。Session.ts の各モデル呼び出し終了箇所から呼ばれる。
  settleAttempt(attempt: object, completed: boolean): void {
    this.currentRecorder();
    const pending = this.pending;
    if (pending?.attempt.deref() !== attempt) return;
    this.pending = undefined;
    if (completed && !pending.oversized)
      this.rememberCompleted(pending.component, pending.text);
  }

  // 【補足】ルート（サブエージェントでない）エージェントのツール呼び出しを観測する。
  // ツール呼び出しの ID もハッシュで sequence 付きで記録する（巻き戻し時に一緒に消すため）。
  // preparing=true（ツール呼び出しの準備が始まった）なら、表示上はそこで直前のテキスト行が閉じるので、
  // 保留中の行を完了扱いで確定する。
  observeRootToolCall(toolCallId: string, preparing: boolean): void {
    this.currentRecorder();
    const id = createHash('sha256').update(toolCallId, 'utf16le').digest('hex');
    if (this.rootToolIds.has(id)) return;
    this.rootToolIds.set(id, ++this.sequence);
    if (this.rootToolIds.size > liveRowLimit)
      this.rootToolIds.delete(this.rootToolIds.keys().next().value!);
    if (!preparing) return;

    const attempt = this.pending?.attempt.deref();
    if (attempt) this.settleAttempt(attempt, true);
  }

  // 【補足】完了した行を live に登録する。空行・上限超過は登録しない。displayedRows で派生する
  // 行（インサイト区切りの断片）もすべて登録し、liveRowLimit を超えたら最古から消す。
  // 呼び出し元: settleAttempt() と、Session.ts（AcpModSession.rememberCompletedReply 経由）。
  rememberCompleted(component: ModRenderSite, text: string): void {
    this.currentRecorder();
    if (!text.trim() || Buffer.byteLength(text) > rowTextLimit) return;
    for (const row of displayedRows(component, text)) {
      const key = rowKey(component, row);
      if (this.live.has(key)) continue;
      this.live.set(key, ++this.sequence);
      if (this.live.size > liveRowLimit)
        this.live.delete(this.live.keys().next().value!);
    }
  }

  // 【補足】依頼された text が、まだストリーミング中の行の先頭部分（prefix）かどうか。
  // そうなら永続トランスクリプトとの照合は行わない（下の MAX_TOKENS 回復のコメント参照）。
  private isPendingPrefix(component: ModRenderSite, text: string): boolean {
    if (this.pending?.component !== component) return false;
    for (const row of displayedRows(component, this.pending.text)) {
      if (row.startsWith(text)) return true;
    }
    return false;
  }

  /** The returned check pins permission to the transcript seen before dispatch. （返す判定関数は、送出前に見たトランスクリプトに権限を固定する） */
  // 【補足】クライアントが翻訳表示を依頼した行を認可する。認可できれば ModRowAuthorization
  // （isCurrent: まだ有効か判定する関数、signal: 無効化時に中断されるシグナル）を返し、できなければ undefined。
  // 呼び出し元: acp-mod-session.ts の AcpModSession.askRow()。結果は services/mod-session.ts の
  // askRow() に渡され、翻訳中も isCurrent() を確認し続ける。
  // 処理の流れ:
  //   1. 空行・上限超過は不可。live に同じキーがあれば即認可（liveAuthorization）。
  //   2. ストリーミング中の行の途中（prefix）なら不可。記録サービスかカーソルが無ければ不可。
  //   3. 永続トランスクリプトを読んで行キー集合を作り、含まれれば認可（persistedAuthorization）。
  //   4. 読み込み中に新しいレコードが確定していれば（カーソルが進んでいれば）、もう一度読んで照合する。
  // 各 await の後で stillCurrent() を再確認するのは、待っている間にセッションのリセットや巻き戻しが
  // 起きていても古い判断で認可しないため。
  async authorize(
    component: ModRenderSite,
    text: string,
  ): Promise<ModRowAuthorization | undefined> {
    if (!text.trim() || Buffer.byteLength(text) > rowTextLimit)
      return undefined;
    const recorder = this.currentRecorder();
    const generation = this.generation.signal;
    const stillCurrent = () => {
      this.currentRecorder();
      return !generation.aborted;
    };
    const signal = recorder?.getBranchAbortSignal() ?? generation;
    const liveAuthorization = { isCurrent: stillCurrent, signal };
    const key = rowKey(component, text);
    if (this.live.has(key)) return liveAuthorization;
    // MAX_TOKENS recovery can persist a prefix before its display row ends.
    // MAX_TOKENS（出力トークン上限）からの回復処理は、表示行が終わる前にその先頭部分を永続化することがある。
    // 【補足】そのため、ストリーミング中の行の途中を永続レコードで認可してしまわないよう isPendingPrefix で除外する。
    const canReadPersisted = () =>
      stillCurrent() && !this.isPendingPrefix(component, text);
    if (!canReadPersisted()) return undefined;
    const cursor = recorder?.getTranscriptCursor().recordId;
    if (!recorder || !cursor) return undefined;

    const rows = await this.readPersisted(recorder, cursor);
    if (!stillCurrent()) return undefined;
    if (this.live.has(key)) return liveAuthorization;
    if (!canReadPersisted()) return undefined;
    const persistedAuthorization = { isCurrent: canReadPersisted, signal };
    if (rows?.has(key)) return persistedAuthorization;
    const nextCursor = recorder.getTranscriptCursor().recordId;
    if (!nextCursor || nextCursor === cursor) return undefined;

    // An assistant record may have committed while the first snapshot loaded.
    // 最初のスナップショットを読み込んでいる間に、アシスタントのレコードが確定したかもしれない。
    const latest = await this.readPersisted(recorder, nextCursor);
    if (!stillCurrent()) return undefined;
    if (this.live.has(key)) return liveAuthorization;
    return canReadPersisted() && latest?.has(key)
      ? persistedAuthorization
      : undefined;
  }

  // 【補足】永続トランスクリプト（現在のブランチの有効なレコード列）から、認可してよい行キー集合を作る。
  // 1. type が 'assistant'・subtype 無し・provenance が無いか 'assistant_output' のレコードだけを
  //    「モデル自身の出力」とみなす（ツール結果や注入メッセージ等は除外）。
  // 2. デーモン用トランスクリプト形式（@qwen-code/sdk/daemon/transcript）へ射影し、ルートエージェントの
  //    assistant / thought ブロックのうち、元レコード（sourceRecordIds）がすべて手順 1 で選んだ
  //    レコードであるものだけをキーに加える。
  // 3. 結果の Promise をカーソル単位でキャッシュし、同じカーソルの同時要求は同じ Promise を共有する。
  //    失敗したらキャッシュを捨てて undefined を返す（次回再読込）。
  // `await import(...)` は動的 import で、必要になるまでモジュールを読み込まない（起動コスト削減）【推測】。
  private async readPersisted(
    recorder: ChatRecordingService,
    cursor: string,
  ): Promise<Set<string> | undefined> {
    if (this.persisted?.cursor !== cursor) {
      const rows = recorder
        .readActiveTranscriptChain()
        .then(async (records) => {
          const { projectChatRecordsToDaemonTranscript } = await import(
            '@qwen-code/sdk/daemon/transcript'
          );
          const modelRecordIds = new Set(
            records
              .filter(
                ({ type, subtype, provenance }) =>
                  type === 'assistant' &&
                  subtype === undefined &&
                  (provenance === undefined ||
                    provenance === 'assistant_output'),
              )
              .map(({ uuid }) => uuid),
          );
          const keys = new Set<string>();
          const { blocks } = projectChatRecordsToDaemonTranscript(records);
          for (const block of blocks) {
            if (
              (block.kind === 'assistant' || block.kind === 'thought') &&
              !block.parentToolCallId &&
              !block.agent &&
              block.sourceRecordIds?.length &&
              block.sourceRecordIds.every((id) => modelRecordIds.has(id))
            ) {
              const component =
                block.kind === 'thought' ? 'Thinking' : 'AssistantMessage';
              for (const text of displayedRows(component, block.text))
                keys.add(rowKey(component, text));
            }
          }
          return keys;
        });
      this.persisted = { cursor, rows };
    }

    const pending = this.persisted;
    try {
      return await pending.rows;
    } catch {
      if (this.persisted === pending) this.persisted = undefined;
      return undefined;
    }
  }
}
