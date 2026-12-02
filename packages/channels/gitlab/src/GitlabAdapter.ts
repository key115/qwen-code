// 【補足】このファイルの役割: GitLab 用チャネルアダプター（GitlabChannel）。Webhook ではなく
// GitLab の「To-Do リスト」API を定期ポーリングし、ボットがメンション・アサイン・レビュー依頼などを
// 受けたときに生成される To-Do を 1 件ずつエージェントへの入力（Envelope）に変換する。
// エージェントの応答は Issue / Merge Request へのコメント（note）として投稿する。
//   - 基底クラス: packages/channels/base/src/PollingChannelBase.ts（ポーリングループとカーソル永続化）
//   - 生成元: packages/channels/gitlab/src/index.ts の plugin.createChannel()
//   - プラグイン登録: packages/cli/src/commands/channel/channel-registry.ts
//   - GitHub 版の兄弟実装: packages/channels/github/src/GithubAdapter.ts
// GitLab API クライアントには @gitbeaker/rest を使う。
import process from 'node:process';
import type {
  ChannelAgentBridge,
  ChannelBaseOptions,
  ChannelConfig,
  Envelope,
} from '@qwen-code/channel-base';
import {
  lowercaseGroupAllowedUsers,
  PollingChannelBase,
} from '@qwen-code/channel-base';
import { Gitlab, type TodoSchema } from '@gitbeaker/rest';
import { z } from 'zod';
import { testBotMention, stripBotMention } from './mention.js';

// 【補足】GitLab チャネル固有の設定。
//   - baseUrl: セルフホスト GitLab の URL（未指定なら https://gitlab.com）
//   - action_prompt_template: To-Do の action_name（例: 'mentioned', 'assigned'）→ メタデータ用テンプレート。
//     テンプレートが無い action の To-Do は処理されずスキップされる（index.ts の説明文も参照）。
interface GitlabConfig extends ChannelConfig {
  baseUrl?: string;
  action_prompt_template?: Record<string, string>;
}

// 【補足】ポーリングカーソル（どこまで処理したか）。PollingChannelBase がディスクに保存する。
//   - lastProcessedId: 処理済みの最大 To-Do ID。これ以下の ID は再処理しない。
//   - initialized: 初回ポーリング（既存 To-Do の読み捨て）が済んだか。
interface GitlabCursor {
  lastProcessedId: number;
  initialized: boolean;
}

// 【補足】To-Do の対象（Issue または MR）。iid はプロジェクト内の番号（例: #42 / !7）で、
// グローバル ID ではない点に注意。
interface GitlabTarget {
  iid: number;
  title: string;
  isMr: boolean;
}

// 【補足】ディスクから読んだカーソル JSON の形を zod で実行時検証するためのスキーマ。
// TypeScript の型は実行時に消えるため、壊れた・古い形式のファイルをここで弾く（validateCursor で使用）。
const cursorSchema = z.object({
  lastProcessedId: z.number(),
  initialized: z.boolean(),
});

// 【補足】GitLab チャネル本体。PollingChannelBase<GitlabCursor> のジェネリクス引数でカーソル型を指定している。
// フィールド:
//   - api: GitLab API クライアント。connect() で生成するため `!`（definite assignment assertion、
//     「後で必ず代入する」とコンパイラに伝える構文）を付けている。
//   - botUsername: ボット自身のユーザー名。自分が作った To-Do の無視やメンション判定に使う。
//   - descriptionCache: 1 回のポーリング内で Issue/MR 本文の重複取得を避けるキャッシュ（pollOnce の先頭でクリア）。
//   - reactions: messageId（= To-Do ID）→ 👀 リアクションを付ける対象コメントの情報。
//     award は付与 API 呼び出しの Promise で、完了後に onPromptEnd で外すために awardId を保持する。
export class GitlabChannel extends PollingChannelBase<GitlabCursor> {
  private api!: InstanceType<typeof Gitlab>;
  private apiHost = 'https://gitlab.com';
  private botUsername = '';
  private descriptionCache = new Map<string, string>();
  private readonly reactions = new Map<
    string,
    {
      target: GitlabTarget;
      noteId: number;
      award?: Promise<{ awardId: number }>;
    }
  >();

  constructor(
    name: string,
    config: GitlabConfig & Record<string, unknown>,
    bridge: ChannelAgentBridge,
    options?: ChannelBaseOptions,
  ) {
    super(name, config, bridge, options);
  }

  // 【補足】保存済みカーソルが無い（初回起動）ときに PollingChannelBase から呼ばれる初期値。
  protected createInitialCursor(): GitlabCursor {
    return { lastProcessedId: 0, initialized: false };
  }

  // 【補足】ディスクから読んだカーソルを検証する。形が合わなければ null を返し、基底クラスは初期カーソルを使う。
  protected override validateCursor(parsed: unknown): GitlabCursor | null {
    const result = cursorSchema.safeParse(parsed);
    return result.success ? result.data : null;
  }

  /**
   * GitLab routing is case-insensitive, but the API reports the canonical
   * `path_with_namespace` spelling, which preserves case (for example
   * `CalcProgrammer1/OpenRGB`). Match configured groups case-insensitively so
   * an allowlist typed in any case still admits the project — and still applies
   * that project's sender policy — mirroring GitHub.
   *
   * 日本語
   * GitLab のルーティングは大文字小文字を区別しないが、API は `path_with_namespace` の正式表記を
   * 大文字小文字そのままで返す（例: `CalcProgrammer1/OpenRGB`）。そこで設定のグループ（= プロジェクト）を
   * 大文字小文字を区別せず照合し、どんな表記で書かれた許可リスト（allowlist）でもそのプロジェクトを
   * 受け入れ、かつそのプロジェクトの送信者ポリシーも適用されるようにする——GitHub 版と同じ挙動。
   * 【補足】基底 ChannelBase の GroupGate がグループ ID を比較する前にこのメソッドで正規化する。
   */
  protected override normalizeGroupId(groupId: string): string {
    return groupId.toLowerCase();
  }

  // 【補足】接続処理（ChannelBase のライフサイクルから呼ばれる）。手順:
  //   1. baseUrl から API ホストを決定（末尾の `/` を除去）
  //   2. テンプレート未設定・groupPolicy 不適切なら警告を stderr に出す（起動自体は継続）
  //   3. API クライアントを生成し、トークンの持ち主（= ボット）のユーザー名を取得
  //   4. 許可ユーザー・オペレーター名を小文字化（GitLab ユーザー名は大文字小文字を区別しないため、
  //      buildEnvelope の senderId も小文字化して照合をそろえる）
  //   5. ポーリングループを開始
  async connect(): Promise<void> {
    const cfg = this.config as GitlabConfig;
    this.apiHost = (cfg.baseUrl || 'https://gitlab.com').replace(/\/+$/, '');

    if (
      !cfg.action_prompt_template ||
      Object.keys(cfg.action_prompt_template).length === 0
    ) {
      process.stderr.write(
        `[Channel:${this.name}] warning: action_prompt_template is not configured; no todos will be processed\n`,
      );
    }

    if (
      cfg.groupPolicy !== 'open' &&
      cfg.groupPolicy !== 'allowlist' &&
      cfg.groupPolicy !== 'pairing'
    ) {
      process.stderr.write(
        `[Channel:${this.name}] warning: groupPolicy is "${cfg.groupPolicy ?? 'disabled'}"; must be "open", "allowlist" (with the project listed), or "pairing" (after one-time group approval) for todos to be dispatched\n`,
      );
    }

    this.api = new Gitlab({
      host: this.apiHost,
      token: cfg.token,
    });

    const user = await this.api.Users.showCurrentUser();
    this.botUsername = user.username;

    const allowed = (this.config.allowedUsers ?? []).map((u) =>
      u.toLowerCase(),
    );
    this.config.allowedUsers = allowed;
    this.gate.replaceAllowedUsers(allowed);
    lowercaseGroupAllowedUsers(this.config.groups);
    if (this.config.operators) {
      this.config.operators = this.config.operators.map((u) => u.toLowerCase());
    }

    this.startPollLoop();
  }

  disconnect(): void {
    this.stopPollLoop();
  }

  // 【補足】GitLab では投稿先が必ず Issue/MR（= スレッド）なので、スレッド指定のない送信は受け付けない。
  async sendMessage(_chatId: string, _text: string): Promise<void> {
    throw new Error(
      `[Channel:${this.name}] sendMessage requires a threadId; use sendThreadMessage`,
    );
  }

  // 【補足】応答の投稿先を決めて note を作成する。chatId はプロジェクトパス（例: "group/project"）、
  // threadId は "issue:<iid>" または "mr:<iid>" 形式（processTodo() で組み立てたもの）。
  // sourceLabel（タスク等の発信元ラベル）があれば Markdown 用にエスケープして本文の前に付ける。
  protected override async sendThreadMessage(
    chatId: string,
    threadId: string | undefined,
    text: string,
    sourceLabel?: string,
  ): Promise<void> {
    if (!threadId) {
      throw new Error(
        `[Channel:${this.name}] sendThreadMessage requires a threadId (e.g. "issue:42" or "mr:7")`,
      );
    }
    const match = threadId.match(/^(?:issue|mr):(\d+)$/);
    if (!match) {
      throw new Error(
        `[Channel:${this.name}] invalid threadId format: ${threadId}`,
      );
    }
    const targetType = threadId.startsWith('mr:') ? 'mr' : 'issue';
    await this.createNote(
      chatId,
      targetType,
      Number(match[1]),
      this.formatMarkdownAttributedText(text, sourceLabel),
    );
  }

  // 【補足】エージェントがこのメッセージの処理を開始したときに ChannelBase から呼ばれるフック。
  // コメント（note）経由のメンションなら、そのコメントに 👀（'eyes'）絵文字リアクションを付けて
  // 「処理中」であることを知らせる。API 呼び出しは待たず（fire-and-forget）、Promise を entry.award に保持する。
  // 失敗時は award を undefined に戻し、onPromptEnd で存在しないリアクションを消そうとしないようにする。
  // `void promise.catch(...)` は「戻り値の Promise を意図的に待たない」ことを lint に示す書き方。
  protected override onPromptStart(
    chatId: string,
    _sessionId: string,
    messageId?: string,
  ): void {
    if (!messageId) return;
    const entry = this.reactions.get(messageId);
    if (!entry || entry.award) return;
    const api = entry.target.isMr
      ? this.api.MergeRequestNoteAwardEmojis
      : this.api.IssueNoteAwardEmojis;
    entry.award = api
      .award(chatId, entry.target.iid, entry.noteId, 'eyes')
      .then((r) => ({ awardId: r.id }));
    void entry.award.catch((err) => {
      entry.award = undefined;
      process.stderr.write(
        `[Channel:${this.name}] failed to acknowledge note ${entry.noteId}: ${err}\n`,
      );
    });
  }

  // 【補足】処理完了時のフック。reactions からエントリを消し、付与済みの 👀 リアクションを外す。
  // 付与がまだ完了していない可能性があるため、award の Promise の完了を待ってから remove を呼ぶ。
  protected override onPromptEnd(
    chatId: string,
    _sessionId: string,
    messageId?: string,
  ): void {
    if (!messageId) return;
    const entry = this.reactions.get(messageId);
    if (!entry) return;
    this.reactions.delete(messageId);
    if (!entry.award) return;
    const api = entry.target.isMr
      ? this.api.MergeRequestNoteAwardEmojis
      : this.api.IssueNoteAwardEmojis;
    void entry.award
      .then(({ awardId }) =>
        api.remove(chatId, entry.target.iid, entry.noteId, awardId),
      )
      .catch((err) => {
        process.stderr.write(
          `[Channel:${this.name}] failed to remove acknowledgement from note ${entry.noteId}: ${err}\n`,
        );
      });
  }

  // 【補足】1 回分のポーリング処理（PollingChannelBase のループから定期的に呼ばれる。例外を投げると
  // 基底クラスが指数バックオフで再試行し、正常終了するとカーソルが保存される）。手順:
  //   1. テンプレートが 1 つも無ければ何もしない
  //   2. 未完了（pending）の To-Do を全件取得
  //   3. 初回のみ: 既存の To-Do を処理せずすべて「完了」にし、最大 ID をカーソルに記録
  //      （起動前に溜まっていた古い依頼にいきなり応答しないため）
  //   4. 2 回目以降: lastProcessedId より新しい To-Do を ID 昇順で処理し、古いものは完了にする
  //   5. 各 To-Do について対象種別・テンプレートを確認し processTodo() で Envelope 化してエージェントへ渡す
  //   6. 処理の成否にかかわらずカーソルを進め、To-Do を完了にする（失敗時はエラーコメントを投稿）
  protected async pollOnce(): Promise<void> {
    const templates = (this.config as GitlabConfig).action_prompt_template;
    if (!templates || Object.keys(templates).length === 0) return;

    this.descriptionCache.clear();
    const lastId = this.cursor.lastProcessedId;

    const allTodos = (await this.api.TodoLists.all({
      state: 'pending',
    })) as TodoSchema[];

    // First poll: drain all pre-existing todos without processing them.
    // 初回ポーリング: 既存の To-Do はすべて処理せずに読み捨てる。
    // 【補足】done() は完了を待たず（.catch で失敗を無視）並行に投げている。失敗しても
    // カーソルが maxId まで進むため再処理はされず、次回以降の「id <= lastId は done」処理で再度片付けられる。
    if (!this.cursor.initialized) {
      if (allTodos.length > 0) {
        const maxId = allTodos.reduce((m, t) => (t.id > m ? t.id : m), 0);
        for (const t of allTodos) {
          this.api.TodoLists.done({ todoId: t.id }).catch(() => {});
        }
        this.cursor.lastProcessedId = maxId;
      }
      this.cursor.initialized = true;
      return;
    }

    // 【補足】未処理（lastId より新しい）To-Do を古い順に並べる。ID 順に処理することで、
    // 途中で失敗・停止してもカーソル（lastProcessedId）より前は処理済みという不変条件が保たれる。
    const todos = allTodos
      .filter((t) => t.id > lastId)
      .sort((a, b) => a.id - b.id);

    // 【補足】既に処理済みなのに pending のまま残っている To-Do（前回の done() 失敗など）を完了にする。
    for (const t of allTodos) {
      if (t.id <= lastId) {
        this.api.TodoLists.done({ todoId: t.id }).catch(() => {});
      }
    }

    for (const todo of todos) {
      // 【補足】プロジェクトに属さない To-Do や、Issue/MR 以外（コミット、エピック等）が対象のものはスキップ。
      if (
        !todo.project ||
        (todo.target_type !== 'Issue' && todo.target_type !== 'MergeRequest')
      ) {
        await this.skipTodo(todo);
        continue;
      }
      const raw = (todo.target || {}) as { iid?: number; title?: string };
      if (!raw.iid) {
        await this.skipTodo(todo);
        continue;
      }
      const target: GitlabTarget = {
        iid: raw.iid,
        title: raw.title ?? '',
        isMr: todo.target_type === 'MergeRequest',
      };

      const template = this.resolveTemplate(templates, todo.action_name);
      if (!template) {
        await this.skipTodo(todo);
        continue;
      }

      // 【補足】チャット ID にはプロジェクトのフルパス（例: "group/sub/project"）を使う。
      // これがグループポリシー（groups 設定・allowlist）の照合キーにもなる（normalizeGroupId 参照）。
      const chatId = todo.project.path_with_namespace;

      // 【補足】processTodo() 自体の失敗（本文取得の API エラー等）は、ユーザーに再メンションを促す
      // コメントを投稿して握りつぶし、ループを止めない。後続の To-Do 処理を妨げないため。
      try {
        await this.processTodo(todo, target, template, chatId);
      } catch (err) {
        process.stderr.write(
          `[Channel:${this.name}] error processing todo ${todo.id}: ${err}\n`,
        );
        try {
          await this.createNote(
            chatId,
            target.isMr ? 'mr' : 'issue',
            target.iid,
            '⚠️ Failed to process this request. Please re-mention the bot to retry.',
          );
        } catch {
          // best-effort error comment
          // エラーコメントの投稿はベストエフォート（失敗しても無視）
        }
      }

      // 【補足】成否にかかわらずカーソルを進める（同じ To-Do を何度も処理・再試行しない設計）。
      this.cursor.lastProcessedId = todo.id;

      try {
        await this.api.TodoLists.done({ todoId: todo.id });
      } catch {
        // best-effort cleanup
        // 後片付けはベストエフォート（失敗しても無視）
      }
    }
  }

  // 【補足】処理対象外の To-Do を完了にし、カーソルを進める（次回以降に再び拾わないため）。
  private async skipTodo(todo: TodoSchema): Promise<void> {
    try {
      await this.api.TodoLists.done({ todoId: todo.id });
    } catch {
      // best-effort cleanup
      // 後片付けはベストエフォート（失敗しても無視）
    }
    this.cursor.lastProcessedId = todo.id;
  }

  // 【補足】To-Do の action_name に対応するテンプレートを選ぶ。'directly_addressed'（コメントが @bot で
  // 始まる場合の action）専用のテンプレートが無ければ 'mentioned' のテンプレートで代用する。
  // 該当なしなら undefined → 呼び出し元（pollOnce）でスキップされる。
  private resolveTemplate(
    templates: Record<string, string>,
    actionName: string,
  ): string | undefined {
    if (templates[actionName]) return templates[actionName];
    if (actionName === 'directly_addressed') return templates['mentioned'];
    return undefined;
  }

  // 【補足】1 件の To-Do を Envelope（チャネル共通の受信メッセージ形式）に変換し、handleInbound() で
  // エージェントへ渡す。ポイント:
  //   - ボット自身が作者の To-Do は無視（自己応答ループ防止）
  //   - target_url が `#note_<id>` で終わる → コメント（note）でのメンション。本文は To-Do の body（コメント本文）
  //   - それ以外（Issue/MR 本文でのメンション、アサイン等）→ Issue/MR の description を本文として使う
  //   - コメント経由でも、テンプレートが %description% を使うなら description を取得（失敗してもメタデータだけ欠ける扱い）
  //   - threadId を "issue:<iid>" / "mr:<iid>" とし、セッションを Issue/MR 単位に分ける
  //     （index.ts の defaultSessionScope: 'chat_thread'）
  private async processTodo(
    todo: TodoSchema,
    target: GitlabTarget,
    template: string,
    chatId: string,
  ): Promise<void> {
    if (todo.author.username === this.botUsername) return;

    const targetType = target.isMr ? 'mr' : 'issue';
    const threadId = `${targetType}:${target.iid}`;
    const noteMatch = todo.target_url.match(/#note_(\d+)$/);
    const isNoteMention = noteMatch !== null;
    const messageId = String(todo.id);
    const needsDescription =
      !isNoteMention || template.includes('%description%');

    let description = '';
    if (needsDescription) {
      // 【補足】コメント経由ではメタデータ用途なので失敗を許容、本文として使う場合は失敗を上へ伝播させる。
      if (isNoteMention) {
        try {
          description = await this.fetchDescription(
            chatId,
            targetType,
            target.iid,
          );
        } catch (err) {
          process.stderr.write(
            `[Channel:${this.name}] fetchDescription failed (metadata only): ${err}\n`,
          );
        }
      } else {
        description = await this.fetchDescription(
          chatId,
          targetType,
          target.iid,
        );
      }
    }

    const text = isNoteMention
      ? todo.body || ''
      : description || todo.body || '';
    if (!text) return;

    const envelope = this.buildEnvelope(
      text,
      todo.author.username,
      chatId,
      threadId,
      messageId,
      this.buildMetadata(
        template,
        todo,
        target,
        chatId,
        todo.author.username,
        String(todo.id),
        description,
      ),
      true,
    );

    // 【補足】コメント経由なら、onPromptStart で 👀 を付けるための情報を登録する。
    // `noteMatch!` の `!` は非 null アサーション（isNoteMention が true なら null でないことが確定している）。
    if (isNoteMention) {
      this.reactions.set(messageId, {
        target,
        noteId: Number(noteMatch![1]),
      });
    }
    try {
      await this.handleInbound(envelope);
    } catch (err) {
      process.stderr.write(
        `[Channel:${this.name}] error processing todo ${todo.id}: ${err}\n`,
      );
      try {
        await this.createNote(
          chatId,
          targetType,
          target.iid,
          this.formatMarkdownAttributedText(
            '⚠️ Failed to process this request. Please re-mention the bot to retry.',
            this.getInboundErrorSourceLabel(envelope),
          ),
        );
      } catch {
        // best-effort error comment
        // エラーコメントの投稿はベストエフォート（失敗しても無視）
      }
    } finally {
      // 【補足】handleInbound が onPromptEnd を呼ばずに終わった場合（ゲートで拒否された等）でも
      // reactions にエントリが残らないよう、ここで確実に削除する。
      this.reactions.delete(messageId);
    }
  }

  // 【補足】Issue/MR の本文（description）を取得する。キーは "プロジェクト/種別/iid"。
  // 同じポーリング内で同じ対象の To-Do が複数あっても API 呼び出しは 1 回で済む。
  private async fetchDescription(
    chatId: string,
    targetType: string,
    iid: number,
  ): Promise<string> {
    const cacheKey = `${chatId}/${targetType}/${iid}`;
    const cached = this.descriptionCache.get(cacheKey);
    if (cached !== undefined) return cached;

    let description: string;
    if (targetType === 'mr') {
      const mr = await this.api.MergeRequests.show(chatId, iid);
      description = mr.description || '';
    } else {
      const issue = await this.api.Issues.show(iid, { projectId: chatId });
      description = issue.description || '';
    }
    this.descriptionCache.set(cacheKey, description);
    return description;
  }

  // 【補足】チャネル共通の Envelope を組み立てる。
  //   - senderId は小文字化（connect() で許可ユーザーを小文字化したのと照合をそろえる）
  //   - text からはボットへの @メンションを除去（エージェントに `@bot` を見せない）
  //   - isGroup: true（Issue/MR は常に複数人の場なのでグループ扱い → groupPolicy が適用される）
  //   - forceMentioned: To-Do は「ボットが呼ばれた」ことを GitLab 側が保証しているので、
  //     アサイン等で本文にメンションが無くても isMentioned を true にする（グループのメンション必須判定を通すため）
  //   - metadata: テンプレートを展開した文字列。ChannelBase がプロンプトに付加情報として添える
  private buildEnvelope(
    rawBody: string,
    authorUsername: string,
    chatId: string,
    threadId: string,
    messageId: string,
    metadata: string,
    forceMentioned = false,
  ): Envelope {
    const isMentioned =
      forceMentioned || testBotMention(rawBody, this.botUsername);
    return {
      channelName: this.name,
      senderId: authorUsername.toLowerCase(),
      senderName: authorUsername,
      chatId,
      threadId,
      messageId,
      text: stripBotMention(rawBody, this.botUsername),
      isGroup: true,
      isMentioned,
      isReplyToBot: false,
      metadata,
    };
  }

  private buildMetadata(
    template: string,
    todo: TodoSchema,
    target: GitlabTarget,
    chatId: string,
    author: string,
    commentId: string,
    description: string,
  ): string {
    const vars: Record<string, string> = {
      project: chatId,
      project_url: `${this.apiHost}/${chatId}`,
      author,
      target_type: todo.target_type,
      iid: String(target.iid),
      title: target.title,
      description,
      todo_id: commentId,
    };
    // 【補足】テンプレート展開: `%name%` を vars の値に置換し、`%%` はリテラルの `%` にする。
    // 未知の変数（vars に無いキー）は置換せず元の `%name%` のまま残す。
    // 例: "Project: %project% | 100%%" → "Project: group/proj | 100%"
    return template.replace(/%%|%(\w+)%/g, (match, key: string) => {
      if (match === '%%') return '%';
      return vars[key] ?? match;
    });
  }

  // 【補足】Issue または MR にコメント（note）を投稿する。応答・エラー通知の共通出口。
  private async createNote(
    chatId: string,
    targetType: string,
    iid: number,
    body: string,
  ): Promise<void> {
    if (targetType === 'mr') {
      await this.api.MergeRequestNotes.create(chatId, iid, body);
    } else {
      await this.api.IssueNotes.create(chatId, iid, body);
    }
  }
}
