/**
 * QQ group-management tools exposed to the agent as client MCP tools.
 *
 * The model calls these tools autonomously during a turn; the adapter owns the
 * chat binding and the credentials, this module owns the schemas, argument
 * validation, and the mapping from QQ error codes to text the model can act
 * on. Tools marked `reserved` call an endpoint the open platform currently
 * gates behind an invite-only allowlist: they are wired and callable, and
 * surface the platform's refusal instead of a silent no-op.
 *
 * 日本語
 * エージェントにクライアント MCP ツールとして公開する、QQ グループ管理ツール群。
 *
 * モデルはターン中にこれらのツールを自律的に呼び出す。チャットとの紐付けと資格情報はアダプターが担い、
 * このモジュールはスキーマ、引数の検証、そして QQ のエラーコードからモデルが対処できるテキストへの
 * 変換を担う。`reserved`（予約）と記したツールは、オープンプラットフォームが現在招待制の許可リストで
 * 制限しているエンドポイントを呼ぶ: 配線済みで呼び出し可能であり、黙って何もしないのではなく
 * プラットフォームの拒否をそのまま伝える。
 *
 * @see https://bot.q.qq.com/wiki/develop/api-v2/server-inter/group/manage/
 */

// 【補足】このファイルの役割: メッセージ撤回・ミュート・入会申請の審査・自動承認ストラテジー・
// メンバーのキック・ブラックリストなど 18 個のグループ管理ツールを定義する。
// 呼び出し元: packages/channels/qqbot/src/QQChannel.ts の registerModerationTools()。設定
// moderationTools: true のときだけ buildModerationTools() の結果を bridge.registerChannelTool() で登録する。
// 構造: 各ツールは ToolSpec（名前・説明・JSON Schema・build 関数・format 関数）として宣言的に定義され、
// buildModerationTools() の共通ハンドラーが「未知引数の拒否 → チャット解決 → build で HTTP リクエスト組み立て
// → deps.request（QQChannel.requestModerationApi → api.ts の requestQQApi）→ 結果整形」を行う。
// 引数エラーは ToolInputError としてモデルに返し（isError: true）、モデルが自己修正できるようにしている。

import type {
  ChannelLoopToolResult,
  ChannelToolDefinition,
} from '@qwen-code/channel-base';
import type { QQApiMethod } from './api.js';

// 【補足】API 呼び出し結果の判別可能なユニオン型。ok: false で status が 0 のときは
// ネットワーク障害やタイムアウトなど、プラットフォームの応答が得られなかったことを表す
// （QQChannel.requestModerationApi() の catch 節を参照）。
export type ModerationApiResult =
  | { ok: true; status: number; data: unknown }
  | { ok: false; status: number; code?: number; message: string };

// 【補足】ツールの操作対象チャット。isGroup が false なら C2C（1 対 1）チャット。
export interface ModerationChat {
  chatId: string;
  isGroup: boolean;
}

// 【補足】ツールが QQChannel に依存する機能を注入するインターフェース（テストではモックに差し替える）。
export interface ModerationToolDeps {
  /**
   * Chat the turn in progress is about. The channel resolves this from the
   * current turn's envelope, not from the session's routed target: one session
   * can serve many chats under a shared `sessionScope`.
   *
   * 日本語
   * 進行中のターンが対象としているチャット。チャネルはこれをセッションのルーティング先からではなく、
   * 現在のターンのエンベロープから解決する: 共有の `sessionScope` では 1 つのセッションが多数のチャットを扱い得るため。
   */
  resolveChat(sessionId: string): ModerationChat | undefined;
  /** True when the channel is configured not to resolve targets by member. （チャネルがメンバー指定で対象を解決しない設定のとき true。moderationRecallWindowMs が 0 の場合） */
  memberRecallDisabled: boolean;
  /** Member whose turn is in progress, when the turn came from a member. （ターンがメンバーから来た場合、そのターンを発したメンバー） */
  currentSenderId(sessionId: string): string | undefined;
  /** Newest still-tracked message from a member in the chat. （チャット内でまだ追跡しているそのメンバーの最新メッセージ ID） */
  recentMemberMessage(chatId: string, senderId: string): string | undefined;
  /** Forget a message that was just recalled, so a later call resolves the previous one. （撤回したばかりのメッセージを忘れ、後の呼び出しがその 1 つ前のメッセージに解決されるようにする） */
  dropRecentMessage(chatId: string, messageId: string): void;
  // 【補足】QQ REST API を呼ぶ。HTTP エラーも例外ではなく ModerationApiResult として返る。
  request(input: {
    method: QQApiMethod;
    path: string;
    body?: Record<string, unknown>;
  }): Promise<ModerationApiResult>;
  log(message: string): void;
}

/** The message a recall request resolved to, for logging and the model-visible echo. （撤回リクエストが解決した対象メッセージ。ログとモデルに見せる結果の表示に使う） */
interface RecallTarget {
  chatId: string;
  messageId: string;
  /** Which argument resolved the target. （どの引数で対象が決まったか） */
  source: 'message_id' | 'member_openid';
}

// 【補足】ToolSpec.build() が返す HTTP リクエストの記述（メソッド・パス・ボディ）と付随情報。
interface ToolRequest {
  method: QQApiMethod;
  path: string;
  body?: Record<string, unknown>;
  /** Only recall resolves a concrete message; the other tools carry no target. （具体的なメッセージに解決するのは撤回だけ。他のツールは target を持たない） */
  target?: RecallTarget;
  /** Model-visible subject of a call that names members directly (mute). （メンバーを直接指定する呼び出し（ミュート等）の、モデルに見せる対象の要約） */
  summary?: string;
}

// 【補足】ツール 1 つ分の宣言的な仕様。build() は引数を検証して ToolRequest を作り（不正なら
// ToolInputError を投げる）、format() は成功時のレスポンスをモデル向けの文字列に整形する（省略時は JSON 文字列化）。
// `format?(...)` の `?` はメソッドが省略可能であることを示す。
interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Group-scoped endpoints reject direct-message sessions. （グループ単位のエンドポイントはダイレクトメッセージのセッションを拒否する） */
  groupOnly?: boolean;
  /** Bot-scoped endpoints (join-approval strategies) need no chat binding. （Bot 単位のエンドポイント（入会自動承認ストラテジー）はチャットの紐付けを必要としない） */
  botLevel?: boolean;
  /** The platform's 40062003 answer may name the target-member rule. （プラットフォームの 40062003 応答が、対象メンバーに関するルールを示し得る） */
  memberTarget?: boolean;
  build(
    args: Record<string, unknown>,
    deps: ModerationToolDeps,
    chat: ModerationChat | undefined,
    sessionId: string,
  ): ToolRequest;
  format?(
    data: unknown,
    target: RecallTarget | undefined,
    request: ToolRequest,
  ): string;
}

// 【補足】ツール説明文に付け足す共通の注意書き。モデルが「管理者権限が必要」「予約 API で失敗し得る」
// ことを事前に知り、失敗を成功と誤解しないようにするためのもの。
const ADMIN_NOTE =
  'Requires the bot to be a group admin; the platform refuses otherwise.';
const RESERVED_NOTE =
  'Reserved interface: this endpoint is currently invite-only on the QQ open platform (error 11253 unless the bot app is allowlisted), so report the platform answer instead of assuming success.';

/** `groupPath` needs the chat bound to the session. （`groupPath` にはセッションに紐付いたチャットが必要） */
function requireGroup(chat: ModerationChat | undefined): ModerationChat {
  if (!chat || !chat.isGroup) {
    throw new ToolInputError(
      'This tool only applies to a QQ group chat session.',
    );
  }
  return chat;
}

/** The handler rejects a missing binding first; this narrows the type for tools that require one. （紐付けが無い場合はハンドラーが先に拒否する。これは紐付けを必要とするツールのために型を絞り込む） */
// 【補足】戻り値型を `ModerationChat`（undefined を含まない）にすることで、呼び出し側で undefined チェックが不要になる。
function requireBoundChat(chat: ModerationChat | undefined): ModerationChat {
  if (!chat) {
    throw new ToolInputError(
      'No QQ chat is bound to this session yet, so no group action is possible.',
    );
  }
  return chat;
}

// 【補足】`/v2/groups/{group_openid}{suffix}` 形式のパスを作る。ID は encodeURIComponent でエスケープし、
// パスインジェクション（'../' 等の混入）を防ぐ。strategyPath は Bot 単位のストラテジー用パス。
function groupPath(chat: ModerationChat | undefined, suffix: string): string {
  const group = requireGroup(chat);
  return `/v2/groups/${encodePart(group.chatId)}${suffix}`;
}

function strategyPath(strategyId: string, suffix = ''): string {
  return `/v2/groups/join_approval_strategy/${encodePart(strategyId)}${suffix}`;
}

// 【補足】undefined でないパラメータだけをクエリ文字列（?cursor=...&limit=...）として付加する。
function withQuery(
  path: string,
  params: Record<string, string | number | undefined>,
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value));
  }
  const serialized = query.toString();
  return serialized ? `${path}?${serialized}` : path;
}

// 【補足】qq_recall_message: グループ内のメッセージを撤回する。最も慎重に設計されたツールで、
// 対象は message_id（明示）か member_openid（そのメンバーの最新の追跡中メッセージ）のどちらか必須。
// 安全策: (1) 暗黙の対象なし、(2) メンバー指定はターンの送信者本人か送信者なしのターンのみ
// （他メンバーが Bot の管理者権限で他人の発言を消せないように）、(3) C2C は非対応。
const RECALL_TOOL: ToolSpec = {
  name: 'qq_recall_message',
  description:
    "Recall a message in the current QQ group chat. The call requires a target: pass member_openid to recall that member's most recent message the channel still remembers from this chat, or message_id for a platform message id the operator or the channel logs supplied — the channel does not put message ids into the transcript, so ask for one instead of guessing. There is no implicit target, and the tool never recalls the bot's own messages. Member-targeted recall only reaches messages the channel actually received and still tracks: ordinary non-@ group messages arrive only when groupAllPolicy is 'keyword', 'all' or 'log', and the member must be a full member_openid, which requires allowMention (with allowMention: false the transcript carries only a truncated sender name, so only message_id works). A member_openid recall is allowed only when the turn's own sender is that member, or when the turn has no member sender (for example an operator-initiated turn). Recalling another member's message requires the bot to be a group admin. Direct chats are unsupported, because the platform only recalls the bot's own messages there.",
  inputSchema: {
    type: 'object',
    properties: {
      message_id: {
        type: 'string',
        description: 'Explicit id of a message in this group chat.',
      },
      member_openid: {
        type: 'string',
        description:
          "The member's openid whose most recent recorded message should be recalled.",
      },
    },
    additionalProperties: false,
  },
  build(args, deps, chat, sessionId) {
    const bound = requireBoundChat(chat);
    // The platform recalls only the bot's own messages in a direct chat, and
    // this tool never recalls those, so every direct-chat call is unsupported.
    // 日本語: ダイレクトチャットでプラットフォームが撤回できるのは Bot 自身のメッセージだけで、
    // このツールはそれを決して撤回しないので、ダイレクトチャットでの呼び出しはすべて非対応とする。
    if (!bound.isGroup) {
      throw new ToolInputError(
        "qq_recall_message does not support direct chats: the platform only recalls the bot's own messages there, and this tool never recalls a message the bot sent.",
      );
    }
    const explicit = readOptionalString(args, 'message_id');
    const member = readOptionalString(args, 'member_openid');
    let messageId = explicit;
    if (!messageId) {
      // There is no implicit target: a call that names neither cannot say
      // which message it meant, and guessing would sooner or later destroy
      // the wrong one.
      // 日本語: 暗黙の対象は存在しない: どちらも指定しない呼び出しはどのメッセージのことか示せず、
      // 推測すれば遅かれ早かれ間違ったメッセージを消してしまう。
      if (!member) {
        throw new ToolInputError(
          "qq_recall_message needs a target: pass member_openid to recall that member's most recent message the channel still remembers, or message_id for an explicit platform message id (the channel does not make message ids visible, so that id must come from the operator or the channel logs). There is no implicit target.",
        );
      }
      // A group member must not censor another member's message through the
      // bot's admin token: a member-targeted recall is only allowed for the
      // turn's own sender, or on a turn that has no member sender.
      // 日本語: グループのメンバーが、Bot の管理者トークンを通じて別のメンバーのメッセージを
      // 検閲できてはならない: メンバー指定の撤回は、ターンの送信者本人の場合か、メンバーの送信者が
      // いないターン（運用者起点など）の場合にのみ許可する。
      const requester = deps.currentSenderId(sessionId);
      if (requester !== undefined && requester !== member) {
        throw new ToolInputError(
          `qq_recall_message can only recall the sender's own message: this turn was sent by ${requester}, not ${member}. Ask the operator for an explicit message_id instead.`,
        );
      }
      if (deps.memberRecallDisabled) {
        throw new ToolInputError(
          'Member-targeted recall is disabled for this channel (moderationRecallWindowMs is 0), so no message id is reachable from this turn. Do not guess one: ask the operator for the message_id and pass it explicitly.',
        );
      }
      messageId = deps.recentMemberMessage(bound.chatId, member);
      if (!messageId) {
        throw new ToolInputError(
          `No message from ${member} is still tracked for recall in this chat — it may have fallen out of the per-chat history the channel keeps, or was never delivered to the bot (ordinary group messages need groupAllPolicy 'keyword', 'all' or 'log').`,
        );
      }
    }
    return {
      method: 'DELETE',
      path: `/v2/groups/${encodePart(bound.chatId)}/messages/${encodePart(messageId)}`,
      target: {
        chatId: bound.chatId,
        messageId,
        source: explicit ? 'message_id' : 'member_openid',
      },
    };
  },
  format: (_data, target) =>
    target === undefined
      ? 'Message recalled.'
      : `Message recalled (${target.messageId}).`,
};

// 【補足】以下 GROUP_INFO / BOT_STATE は引数なしの参照系ツール（予約 API）。
const GROUP_INFO_TOOL: ToolSpec = {
  name: 'qq_get_group_info',
  description: `Get the current QQ group profile: name, description, category, tags and member count. ${RESERVED_NOTE}`,
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  groupOnly: true,
  build: (_args, _deps, chat) => ({
    method: 'GET',
    path: groupPath(chat, '/info'),
  }),
};

const BOT_STATE_TOOL: ToolSpec = {
  name: 'qq_get_bot_state',
  description: `Get the bot's own state in the current QQ group: member role (member/admin/owner), join time, whether proactive push is allowed, and which messages the group lets the bot receive. ${RESERVED_NOTE}`,
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  groupOnly: true,
  build: (_args, _deps, chat) => ({
    method: 'GET',
    path: groupPath(chat, '/bot_state'),
  }),
};

// 【補足】入会申請の一覧（ページング: cursor と limit）と、その承認／拒否（REVIEW_JOIN_REQUEST）。
const LIST_JOIN_REQUESTS_TOOL: ToolSpec = {
  name: 'qq_list_join_requests',
  description: `List pending join requests for the current QQ group, newest first. ${ADMIN_NOTE}`,
  inputSchema: {
    type: 'object',
    properties: {
      cursor: {
        type: 'string',
        description: 'Pagination cursor from a previous call; omit for page 1.',
      },
      limit: {
        type: 'integer',
        description: 'Page size, default 20, maximum 50.',
      },
    },
    additionalProperties: false,
  },
  groupOnly: true,
  build(args, _deps, chat) {
    return {
      method: 'GET',
      path: withQuery(groupPath(chat, '/join_request_list'), {
        cursor: readOptionalString(args, 'cursor'),
        limit: readPageSize(args, 'limit', 50),
      }),
    };
  },
};

const REVIEW_JOIN_REQUEST_TOOL: ToolSpec = {
  name: 'qq_review_join_request',
  description: `Approve or decline a pending join request for the current QQ group. ${ADMIN_NOTE}`,
  inputSchema: {
    type: 'object',
    properties: {
      member_openid: {
        type: 'string',
        description: 'Openid of the applicant (from qq_list_join_requests).',
      },
      op: {
        type: 'string',
        enum: ['approve', 'decline'],
        description: 'approve to let them in, decline to reject.',
      },
      join_request_id: {
        type: 'string',
        description: 'Join request id from qq_list_join_requests.',
      },
      reject_reason: {
        type: 'string',
        description: 'Reason shown when declining.',
      },
      add_to_member_blacklist: {
        type: 'boolean',
        description: 'Also blacklist the applicant when declining.',
      },
    },
    required: ['member_openid', 'op'],
    additionalProperties: false,
  },
  groupOnly: true,
  build(args, _deps, chat) {
    // 【補足】必須の op だけでボディを作り、任意項目は指定された場合のみ追加する。
    const body: Record<string, unknown> = {
      op: readEnum(args, 'op', ['approve', 'decline']),
    };
    const joinRequestId = readOptionalString(args, 'join_request_id');
    if (joinRequestId) body['join_request_id'] = joinRequestId;
    const rejectReason = readOptionalString(args, 'reject_reason');
    if (rejectReason) body['reject_reason'] = rejectReason;
    const blacklist = readOptionalBoolean(args, 'add_to_member_blacklist');
    if (blacklist !== undefined) body['add_to_member_blacklist'] = blacklist;
    return {
      method: 'POST',
      path: groupPath(
        chat,
        `/approval_join_request/${encodePart(
          readString(args, 'member_openid'),
        )}`,
      ),
      body,
    };
  },
  format: (data) => `Join request handled. ${stringify(data)}`,
};

// 【補足】ミュート状態の参照（GET_MUTE_STATUS）と設定（SET_MUTE）。SET_MUTE は単一メンバー形式
// （member_openid + op）と一括形式（members 配列、最大 20 件）の両方を受け付ける（readMembers 参照）。
const GET_MUTE_STATUS_TOOL: ToolSpec = {
  name: 'qq_get_mute_status',
  description: `Query the current QQ group mute state: the group-wide mute rule and every member-level mute still in effect. ${ADMIN_NOTE}`,
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  groupOnly: true,
  build: (_args, _deps, chat) => ({
    method: 'GET',
    path: groupPath(chat, '/restrict_chat_setting'),
  }),
};

const SET_MUTE_TOOL: ToolSpec = {
  name: 'qq_set_mute',
  description: `Mute or unmute group members in the current QQ group. ${ADMIN_NOTE} Max mute duration is 30 days; only ordinary members can be muted (not the owner, other admins or bots).`,
  inputSchema: {
    type: 'object',
    properties: {
      member_openid: {
        type: 'string',
        description: 'Single member to mute or unmute.',
      },
      members: {
        type: 'array',
        description:
          'Bulk form, at most 20 entries, each {member_openid, op, mute_expire_at}. Both member_openid and op are required on every entry.',
        items: {
          type: 'object',
          properties: {
            member_openid: { type: 'string' },
            op: { type: 'string', enum: ['add', 'update', 'del'] },
            mute_expire_at: {
              type: 'string',
              description:
                'RFC3339 expiry, e.g. 2026-08-05T11:23:05+08:00. For op=del an empty string lifts the mute now.',
            },
          },
          required: ['member_openid', 'op'],
          additionalProperties: false,
        },
      },
      op: {
        type: 'string',
        enum: ['add', 'update', 'del'],
        description:
          'Operation for the single-member form: add mutes, update changes the expiry, del lifts the mute. Required.',
      },
      mute_expire_at: {
        type: 'string',
        description:
          'RFC3339 expiry for the single-member form, e.g. 2026-08-05T11:23:05+08:00. For op=del an empty string lifts the mute now.',
      },
    },
    additionalProperties: false,
  },
  groupOnly: true,
  memberTarget: true,
  build(args, _deps, chat) {
    const members = readMembers(args);
    if (members.length === 0) {
      throw new ToolInputError('member_openid or members is required.');
    }
    if (members.length > 20) {
      throw new ToolInputError('At most 20 members per call.');
    }
    return {
      method: 'POST',
      path: groupPath(chat, '/restrict_chat_setting'),
      body: { members },
      summary: members
        .map((member) => `${member.op} ${member.member_openid}`)
        .join(', '),
    };
  },
  format: (_data, _target, request) =>
    `Mute state updated (${request.summary ?? 'no member'}).`,
};

// 【補足】ここから 6 つは Bot 単位（botLevel: true）の「入会自動承認ストラテジー」系ツール。
// ストラテジーは対象グループとホワイトリストの QQ 番号を持ち、実行するとホワイトリストに該当する
// 入会申請を自動承認する。グループに紐付かないため、C2C セッションからでも呼べる。
const LIST_STRATEGIES_TOOL: ToolSpec = {
  name: 'qq_list_join_approval_strategies',
  description:
    'List the bot-level auto-join-approval strategies currently in effect (bot-wide, not per group), newest first.',
  inputSchema: {
    type: 'object',
    properties: {
      cursor: {
        type: 'string',
        description: 'Pagination cursor from a previous call.',
      },
      limit: {
        type: 'integer',
        description: 'Page size, default 20, maximum 50.',
      },
    },
    additionalProperties: false,
  },
  botLevel: true,
  build(args) {
    return {
      method: 'GET',
      path: withQuery('/v2/groups/join_approval_strategy', {
        cursor: readOptionalString(args, 'cursor'),
        limit: readPageSize(args, 'limit', 50),
      }),
    };
  },
};

const CREATE_STRATEGY_TOOL: ToolSpec = {
  name: 'qq_create_join_approval_strategy',
  description:
    'Create a bot-level auto-join-approval strategy: join requests from whitelisted QQ numbers are approved automatically once the strategy runs. The strategy is created enabled-free (default on) but only takes effect while the bot is a group admin. Provide exactly one of group_openids / group_ids. A bot may hold at most 20 strategies. Whitelist numbers are added separately with qq_set_join_approval_whitelist.',
  inputSchema: {
    type: 'object',
    properties: {
      group_openids: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Group openids the strategy covers, at most 100. Mutually exclusive with group_ids.',
      },
      group_ids: {
        type: 'array',
        items: { type: 'string' },
        description:
          'QQ group numbers the strategy covers (strings, at most 100). Mutually exclusive with group_openids.',
      },
      is_enable: {
        type: 'string',
        enum: ['on', 'off'],
        description: 'Default on.',
      },
      expire_at: {
        type: 'string',
        description: 'RFC3339 expiry; defaults to one year from now.',
      },
      remark: {
        type: 'string',
        description: 'Human-readable note, at most 255 characters.',
      },
    },
    additionalProperties: false,
  },
  botLevel: true,
  build(args) {
    const openids = readStringArray(args, 'group_openids');
    const groupIds = readStringArray(args, 'group_ids');
    // 【補足】「両方 undefined」または「両方指定」のときに真になる、排他的指定（XOR）のチェック。
    if ((openids === undefined) === (groupIds === undefined)) {
      throw new ToolInputError(
        'Pass exactly one of group_openids or group_ids.',
      );
    }
    const body: Record<string, unknown> = {};
    assertMaxEntries(openids, 100, 'group_openids');
    assertMaxEntries(groupIds, 100, 'group_ids');
    if (openids) body['group_openids'] = openids;
    if (groupIds) body['group_ids'] = groupIds.map(toGroupNumber);
    const isEnable = readOptionalEnum(args, 'is_enable', ['on', 'off']);
    if (isEnable) body['is_enable'] = isEnable;
    const expireAt = readOptionalString(args, 'expire_at');
    if (expireAt) body['expire_at'] = expireAt;
    const remark = readOptionalString(args, 'remark');
    assertMaxChars(remark, 255, 'remark');
    if (remark) body['remark'] = remark;
    return { method: 'POST', path: '/v2/groups/join_approval_strategy', body };
  },
  format: (data) => `Strategy created. ${stringify(data)}`,
};

const UPDATE_STRATEGY_TOOL: ToolSpec = {
  name: 'qq_update_join_approval_strategy',
  description:
    'Update a bot-level auto-join-approval strategy: enable/disable it, change its expiry, add or remove covered groups, or change the remark. Group identifiers must use the same form the strategy was created with.',
  inputSchema: {
    type: 'object',
    properties: {
      strategy_id: { type: 'string', description: 'Strategy id.' },
      is_enable: { type: 'string', enum: ['on', 'off'] },
      expire_at: { type: 'string', description: 'RFC3339 expiry.' },
      group_action: {
        type: 'object',
        description: 'Add or remove covered groups.',
        properties: {
          op: { type: 'string', enum: ['add', 'del'] },
          group_openids: { type: 'array', items: { type: 'string' } },
          group_ids: { type: 'array', items: { type: 'string' } },
        },
        required: ['op'],
      },
      remark: { type: 'string' },
    },
    required: ['strategy_id'],
    additionalProperties: false,
  },
  botLevel: true,
  build(args) {
    const body: Record<string, unknown> = {};
    const isEnable = readOptionalEnum(args, 'is_enable', ['on', 'off']);
    if (isEnable) body['is_enable'] = isEnable;
    const expireAt = readOptionalString(args, 'expire_at');
    if (expireAt) body['expire_at'] = expireAt;
    const remark = readOptionalString(args, 'remark');
    assertMaxChars(remark, 255, 'remark');
    if (remark) body['remark'] = remark;
    const action = readGroupAction(args);
    if (action) body['group_action'] = action;
    if (Object.keys(body).length === 0) {
      throw new ToolInputError(
        'Provide at least one of is_enable, expire_at, group_action or remark.',
      );
    }
    return {
      method: 'PATCH',
      path: strategyPath(readString(args, 'strategy_id')),
      body,
    };
  },
  format: (data) => `Strategy updated. ${stringify(data)}`,
};

const DELETE_STRATEGY_TOOL: ToolSpec = {
  name: 'qq_delete_join_approval_strategy',
  description: 'Delete a bot-level auto-join-approval strategy.',
  inputSchema: {
    type: 'object',
    properties: {
      strategy_id: { type: 'string', description: 'Strategy id.' },
    },
    required: ['strategy_id'],
    additionalProperties: false,
  },
  botLevel: true,
  build(args) {
    return {
      method: 'DELETE',
      path: strategyPath(readString(args, 'strategy_id')),
    };
  },
  format: () => 'Strategy deleted.',
};

const EXECUTE_STRATEGY_TOOL: ToolSpec = {
  name: 'qq_execute_join_approval_strategy',
  description:
    'Run a bot-level auto-join-approval strategy now: it scans every covered group and approves pending join requests whose QQ number is whitelisted. Asynchronous, roughly 10 minutes.',
  inputSchema: {
    type: 'object',
    properties: {
      strategy_id: { type: 'string', description: 'Strategy id.' },
    },
    required: ['strategy_id'],
    additionalProperties: false,
  },
  botLevel: true,
  build(args) {
    return {
      method: 'POST',
      path: strategyPath(readString(args, 'strategy_id'), '/execute'),
    };
  },
  format: () => 'Strategy execution started (asynchronous, about 10 minutes).',
};

const SET_WHITELIST_TOOL: ToolSpec = {
  name: 'qq_set_join_approval_whitelist',
  description:
    'Add or remove whitelisted QQ numbers on a bot-level auto-join-approval strategy. At most 10000 numbers per call; a strategy holds at most 100000. Numbers must be strings to avoid precision loss. There is no API to read the numbers back — only the count.',
  inputSchema: {
    type: 'object',
    properties: {
      strategy_id: { type: 'string', description: 'Strategy id.' },
      op: { type: 'string', enum: ['add', 'del'] },
      whitelist_users: {
        type: 'array',
        items: { type: 'string' },
        description: 'QQ numbers as strings, at most 10000 per call.',
      },
    },
    required: ['strategy_id', 'op', 'whitelist_users'],
    additionalProperties: false,
  },
  botLevel: true,
  build(args) {
    const users = readStringArray(args, 'whitelist_users') ?? [];
    if (users.length === 0) {
      throw new ToolInputError('whitelist_users must not be empty.');
    }
    if (users.length > 10000) {
      throw new ToolInputError('At most 10000 numbers per call.');
    }
    return {
      method: 'POST',
      path: strategyPath(readString(args, 'strategy_id'), '/whitelist_users'),
      body: {
        op: readEnum(args, 'op', ['add', 'del']),
        whitelist_users: users.map(toQqNumber),
      },
    };
  },
  format: (data) => `Whitelist updated. ${stringify(data)}`,
};

// 【補足】ここから メンバー一覧・メンバー詳細・キック・ブラックリスト系（いずれも予約 API）。
const LIST_MEMBERS_TOOL: ToolSpec = {
  name: 'qq_list_group_members',
  description: `List group members, up to 30 per page. ${RESERVED_NOTE}`,
  inputSchema: {
    type: 'object',
    properties: {
      cursor: { type: 'string', description: 'Pagination cursor.' },
    },
    additionalProperties: false,
  },
  groupOnly: true,
  build(args, _deps, chat) {
    return {
      method: 'GET',
      path: withQuery(groupPath(chat, '/members'), {
        cursor: readOptionalString(args, 'cursor'),
      }),
    };
  },
};

const GET_MEMBER_TOOL: ToolSpec = {
  name: 'qq_get_group_member',
  description: `Get one group member's details (nickname, role, join time). ${RESERVED_NOTE}`,
  inputSchema: {
    type: 'object',
    properties: {
      member_openid: { type: 'string', description: "The member's openid." },
    },
    required: ['member_openid'],
    additionalProperties: false,
  },
  groupOnly: true,
  build(args, _deps, chat) {
    return {
      method: 'GET',
      path: groupPath(
        chat,
        `/members/${encodePart(readString(args, 'member_openid'))}`,
      ),
    };
  },
};

const KICK_TOOL: ToolSpec = {
  name: 'qq_kick_member',
  description: `Remove one or more members from the current QQ group, optionally blacklisting them. ${RESERVED_NOTE}`,
  inputSchema: {
    type: 'object',
    properties: {
      member_openid: {
        type: 'string',
        description: 'The group member to remove.',
      },
      member_openids: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Bulk form, at most 20 members. Use instead of member_openid.',
      },
      add_to_member_blacklist: {
        type: 'boolean',
        description: 'Also add them to the group blacklist. Default false.',
      },
    },
    additionalProperties: false,
  },
  groupOnly: true,
  memberTarget: true,
  build(args, _deps, chat) {
    const single = readOptionalString(args, 'member_openid');
    const bulk = readStringArray(args, 'member_openids');
    // Reject ambiguity instead of ranking it: silently dropping a named
    // member would remove someone other than what the model asked for.
    // 日本語: 曖昧な指定は優先順位を付けずに拒否する: 指定されたメンバーを黙って捨てると、
    // モデルが求めたのとは別の人を退出させてしまう。
    if (single !== undefined && bulk !== undefined && bulk.length > 0) {
      throw new ToolInputError(
        'Pass either member_openid or member_openids, not both.',
      );
    }
    // An empty bulk array is absence, so a supplied member_openid still resolves.
    // 日本語: 空の一括配列は「指定なし」とみなすので、指定された member_openid は引き続き使われる。
    const memberOpenids =
      bulk !== undefined && bulk.length > 0 ? bulk : single ? [single] : [];
    if (memberOpenids.length === 0) {
      throw new ToolInputError('member_openid or member_openids is required.');
    }
    if (memberOpenids.length > 20) {
      throw new ToolInputError('At most 20 members per call.');
    }
    const addToBlacklist = readOptionalBoolean(args, 'add_to_member_blacklist');
    return {
      method: 'POST',
      path: groupPath(chat, '/batch_remove_members'),
      body: {
        member_openids: memberOpenids,
        ...(addToBlacklist === undefined
          ? {}
          : { add_to_member_blacklist: addToBlacklist }),
      },
      summary: memberOpenids.join(', '),
    };
  },
  format: (data) => `Platform response: ${stringify(data)}`,
};

const LIST_BLACKLIST_TOOL: ToolSpec = {
  name: 'qq_list_member_blacklist',
  description: `List the group blacklist, up to 100 per page. ${RESERVED_NOTE}`,
  inputSchema: {
    type: 'object',
    properties: {
      cursor: { type: 'string', description: 'Pagination cursor.' },
      limit: {
        type: 'integer',
        description: 'Page size, default 20, maximum 100.',
      },
    },
    additionalProperties: false,
  },
  groupOnly: true,
  build(args, _deps, chat) {
    return {
      method: 'GET',
      path: withQuery(groupPath(chat, '/member_blacklist'), {
        cursor: readOptionalString(args, 'cursor'),
        limit: readPageSize(args, 'limit', 100),
      }),
    };
  },
};

const UPDATE_BLACKLIST_TOOL: ToolSpec = {
  name: 'qq_update_member_blacklist',
  description: `Add members to or remove them from the group blacklist. A member who is still in the group cannot be blacklisted — remove them first. ${RESERVED_NOTE}`,
  inputSchema: {
    type: 'object',
    properties: {
      op: { type: 'string', enum: ['add', 'del'] },
      member_openids: {
        type: 'array',
        items: { type: 'string' },
        description: 'At most 20 openids.',
      },
    },
    required: ['op', 'member_openids'],
    additionalProperties: false,
  },
  groupOnly: true,
  build(args, _deps, chat) {
    const openids = readStringArray(args, 'member_openids') ?? [];
    if (openids.length === 0) {
      throw new ToolInputError('member_openids must not be empty.');
    }
    if (openids.length > 20) {
      throw new ToolInputError('At most 20 members per call.');
    }
    return {
      method: 'POST',
      path: groupPath(chat, '/member_blacklist'),
      body: {
        op: readEnum(args, 'op', ['add', 'del']),
        member_openids: openids,
      },
    };
  },
  format: (data) => `Platform response: ${stringify(data)}`,
};

// 【補足】公開するツールの一覧（この順序で登録される）。
const TOOL_SPECS: ToolSpec[] = [
  RECALL_TOOL,
  GROUP_INFO_TOOL,
  BOT_STATE_TOOL,
  LIST_JOIN_REQUESTS_TOOL,
  REVIEW_JOIN_REQUEST_TOOL,
  GET_MUTE_STATUS_TOOL,
  SET_MUTE_TOOL,
  LIST_STRATEGIES_TOOL,
  CREATE_STRATEGY_TOOL,
  UPDATE_STRATEGY_TOOL,
  DELETE_STRATEGY_TOOL,
  EXECUTE_STRATEGY_TOOL,
  SET_WHITELIST_TOOL,
  LIST_MEMBERS_TOOL,
  GET_MEMBER_TOOL,
  KICK_TOOL,
  LIST_BLACKLIST_TOOL,
  UPDATE_BLACKLIST_TOOL,
];

// 【補足】TOOL_SPECS から ChannelToolDefinition（名前・説明・スキーマ・ハンドラー）の配列を作る。
// ハンドラーは全ツール共通で、次の順に処理する:
//  1. スキーマに無い引数名があれば拒否
//  2. チャットを解決（Bot 単位ツール以外はチャット必須、groupOnly はグループ必須）
//  3. spec.build() で引数検証と HTTP リクエスト組み立て
//  4. deps.request() で API 呼び出し。失敗時は describeFailure() でモデル向けの説明に変換
//  5. 撤回なら追跡中メッセージから対象を削除し、format() で結果を整形して返す
export function buildModerationTools(
  deps: ModerationToolDeps,
): ChannelToolDefinition[] {
  return TOOL_SPECS.map((spec) => ({
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    async handler(
      args: Record<string, unknown>,
      context: { sessionId: string },
    ): Promise<string | ChannelLoopToolResult> {
      const fail = (text: string): ChannelLoopToolResult => ({
        text,
        isError: true,
      });
      // The schemas declare additionalProperties: false, but that is advisory
      // to the model and a renamed key must not be dropped silently: dropping
      // it would run something other than what the model named (a kick without
      // the blacklist, a mute that never happens). Reject it instead.
      //
      // 日本語
      // スキーマは additionalProperties: false を宣言しているが、それはモデルへの助言にすぎず、
      // 名前を変えたキーを黙って捨ててはならない: 捨てると、モデルが指定したのとは違う操作が実行される
      // （ブラックリスト登録なしのキック、実行されないミュートなど）。代わりに拒否する。
      const accepted = Object.keys(
        (spec.inputSchema['properties'] ?? {}) as Record<string, unknown>,
      );
      const unknown = Object.keys(args).filter(
        (key) => !accepted.includes(key),
      );
      if (unknown.length > 0) {
        return fail(
          `Unrecognized argument${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}. ${spec.name} accepts only ${listArgs(accepted)}.`,
        );
      }
      const chat = deps.resolveChat(context.sessionId);
      if (!chat && !spec.botLevel) {
        return fail(
          'No QQ chat is bound to this session yet, so no group action is possible.',
        );
      }
      if (spec.groupOnly && !chat?.isGroup) {
        return fail(`${spec.name} only applies to a group chat session.`);
      }
      let request: ToolRequest;
      try {
        request = spec.build(args, deps, chat, context.sessionId);
      } catch (error) {
        if (error instanceof ToolInputError) return fail(error.message);
        throw error;
      }
      const result = await deps.request({
        method: request.method,
        path: request.path,
        ...(request.body === undefined ? {} : { body: request.body }),
      });
      if (!result.ok) {
        const text = describeFailure(spec, result, request.target);
        deps.log(`${spec.name} failed: ${text}`);
        if (request.target !== undefined && result.status === 0) {
          // No platform verdict: the DELETE may or may not have landed, but
          // the id is unusable either way. Leave the entry only on a
          // platform-reported failure, where retrying the same target is safe.
          //
          // 日本語
          // プラットフォームの判定が無い（status 0 = 通信失敗）: DELETE が届いたかどうかは分からないが、
          // どちらにしてもその ID はもう使えない。エントリを残すのは、プラットフォームが失敗を報告した場合
          // （同じ対象へのリトライが安全な場合）だけにする。
          deps.dropRecentMessage(
            request.target.chatId,
            request.target.messageId,
          );
        }
        return fail(text);
      }
      const summary =
        request.target === undefined
          ? request.summary
          : `target=${request.target.chatId}/${request.target.messageId} via=${request.target.source}`;
      deps.log(
        summary === undefined
          ? `${spec.name} ok (HTTP ${result.status})`
          : `${spec.name} ok (HTTP ${result.status}) ${summary}`,
      );
      if (request.target !== undefined) {
        // A successful recall destroys the target, so a repeat member-targeted
        // call must resolve the previous message rather than this one.
        // 日本語: 撤回に成功すると対象は消えるので、メンバー指定の撤回を繰り返したときは
        // このメッセージではなく、その 1 つ前のメッセージに解決されなければならない。
        deps.dropRecentMessage(request.target.chatId, request.target.messageId);
      }
      // 【補足】`spec.format?.(...)` はオプショナル呼び出し。format が未定義なら呼ばずに undefined となり、
      // `??` で JSON 文字列化にフォールバックする。
      const formatted =
        spec.format?.(result.data, request.target, request) ??
        stringify(result.data);
      return formatted;
    },
  }));
}

/** Argument errors are reported to the model, not thrown at the bridge. （引数エラーはブリッジに投げずにモデルへ報告する） */
// 【補足】class 宣言は巻き上げ（hoisting）されないが、ここで使うのは関数呼び出し時（実行時）なので、
// ファイル後方での宣言でも問題ない。
class ToolInputError extends Error {}

/** Join accepted argument names for the unrecognized-key error. （未知キーのエラー用に、受け付ける引数名を "a, b and c" の形に連結する） */
function listArgs(keys: string[]): string {
  if (keys.length === 0) return 'no arguments';
  if (keys.length === 1) return keys[0]!;
  return `${keys.slice(0, -1).join(', ')} and ${keys[keys.length - 1]}`;
}

// 【補足】API の失敗を、モデルが次の行動を決められる説明文に変換する。既知のエラーコード:
//  - 11253: 許可リスト制の API（予約インターフェース）
//  - 40062003: 権限不足（Bot が管理者でない／対象が一般メンバーでない）
//  - 40064004: もう撤回できない（期限切れ等）
//  - 50065001: 撤回失敗（同じ message_id でリトライしてよい）
//  - 40061001: パラメータ不正
// status 0（通信未完了）の撤回では、member 指定でなく message_id でリトライするよう促す
// （その間に新しいメッセージが来ると別のメッセージが対象になり得るため【推測】）。
// `Extract<Union, {ok:false}>` はユニオン型から ok: false の分岐だけを取り出すユーティリティ型。
function describeFailure(
  spec: ToolSpec,
  result: Extract<ModerationApiResult, { ok: false }>,
  target: RecallTarget | undefined,
): string {
  const tool = spec.name;
  switch (result.code) {
    case 11253:
      return `${tool}: the platform refused (11253 ${result.message}) — this endpoint is allowlist-only for the bot app.`;
    case 40062003:
      return `${tool}: the platform refused (40062003 ${result.message}) — no permission for this operation: the bot must be a group admin${spec.memberTarget === true ? ', and the target must be an ordinary member (not the owner, an admin or a bot)' : ''}.`;
    case 40064004:
      return `${tool}: the platform refused (40064004 ${result.message}) — the message can no longer be recalled.`;
    case 50065001:
      return `${tool}: the platform failed to recall the message (50065001 ${result.message}); it is safe to retry${target === undefined ? '' : ` with message_id="${target.messageId}"`} so the same message is recalled.`;
    case 40061001:
      return `${tool}: the platform rejected the parameters (40061001 ${result.message}).`;
    default:
      return result.status === 0
        ? `${tool}: the platform call did not complete: ${result.message}${target === undefined ? '' : ` — message_id="${target.messageId}" may or may not have been recalled; retry by message_id instead of by member.`}`
        : `${tool}: platform call failed (HTTP ${result.status}${result.code === undefined ? '' : `, code ${result.code}`}): ${result.message}`;
  }
}

// 【補足】ミュート API に送る 1 メンバー分のエントリ（op: add=ミュート、update=期限変更、del=解除）。
interface MemberEntry {
  op: 'add' | 'update' | 'del';
  member_openid: string;
  mute_expire_at?: string;
}

function readMembers(args: Record<string, unknown>): MemberEntry[] {
  const bulk = args['members'];
  // A present-but-wrong-typed `members` must not fall through to the
  // single-member form: that would act on a different member than the one the
  // model named.
  // 日本語: 存在するが型が違う `members` を単一メンバー形式にフォールスルーさせてはならない:
  // それではモデルが指定したのとは別のメンバーに作用してしまう。
  if (bulk !== undefined && bulk !== null && !Array.isArray(bulk)) {
    throw new ToolInputError('members must be an array of objects.');
  }
  if (Array.isArray(bulk)) {
    return bulk.map((entry, index) => {
      if (typeof entry !== 'object' || entry === null) {
        throw new ToolInputError(`members[${index}] must be an object.`);
      }
      const record = entry as Record<string, unknown>;
      const op = readOptionalEnum(record, 'op', ['add', 'update', 'del']);
      if (op === undefined) {
        throw new ToolInputError(
          `members[${index}].op is required (add, update or del).`,
        );
      }
      const expireAt = readOptionalExpiry(record, 'mute_expire_at');
      return {
        op,
        member_openid: readString(record, 'member_openid'),
        ...(expireAt === undefined ? {} : { mute_expire_at: expireAt }),
      };
    });
  }
  const single = readOptionalString(args, 'member_openid');
  if (!single) return [];
  // The single-member form requires the operation: defaulting a missing op to
  // the destructive 'add' would mute a member the model meant to unmute.
  // 日本語: 単一メンバー形式では操作（op）が必須: op 欠落を破壊的な 'add' にデフォルトすると、
  // モデルがミュート解除するつもりだったメンバーをミュートしてしまう。
  const op = readEnum(args, 'op', ['add', 'update', 'del']);
  const expireAt = readOptionalExpiry(args, 'mute_expire_at');
  return [
    {
      op,
      member_openid: single,
      ...(expireAt === undefined ? {} : { mute_expire_at: expireAt }),
    },
  ];
}

// 【補足】ストラテジー更新の group_action（対象グループの追加／削除）を検証して正規化する。
function readGroupAction(
  args: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const raw = args['group_action'];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object') {
    throw new ToolInputError('group_action must be an object.');
  }
  const record = raw as Record<string, unknown>;
  const openids = readStringArray(record, 'group_openids');
  const groupIds = readStringArray(record, 'group_ids');
  if ((openids === undefined) === (groupIds === undefined)) {
    throw new ToolInputError(
      'group_action needs exactly one of group_openids or group_ids.',
    );
  }
  assertMaxEntries(openids, 100, 'group_action.group_openids');
  assertMaxEntries(groupIds, 100, 'group_action.group_ids');
  return {
    op: readEnum(record, 'op', ['add', 'del']),
    ...(openids ? { group_openids: openids } : {}),
    ...(groupIds ? { group_ids: groupIds.map(toGroupNumber) } : {}),
  };
}

/**
 * QQ group numbers go over the wire as uint64, which JSON carries as a number.
 * Capping the digit count keeps the value inside Number.MAX_SAFE_INTEGER so the
 * conversion cannot silently round a group number to a different group.
 *
 * 日本語
 * QQ のグループ番号は通信上 uint64 として送られ、JSON では数値で運ばれる。桁数を制限して値を
 * Number.MAX_SAFE_INTEGER（2^53-1、約 9×10^15）以内に収めることで、変換がグループ番号を黙って
 * 丸めて別のグループを指してしまうことを防ぐ。
 * 【補足】JavaScript の number は IEEE 754 倍精度浮動小数点で、Java の long のような 64 ビット整数を
 * 正確に表せないため、15 桁までに制限している。
 */
function toGroupNumber(value: string): number {
  if (!/^\d{1,15}$/.test(value)) {
    throw new ToolInputError(`${value} is not a QQ group number.`);
  }
  return Number(value);
}

/** Whitelist entries are documented as strings to avoid precision loss. （ホワイトリストのエントリは精度の欠落を避けるため文字列で送ると文書化されている） */
function toQqNumber(value: string): string {
  if (!/^\d{1,20}$/.test(value)) {
    throw new ToolInputError(`${value} is not a QQ number.`);
  }
  return value;
}

// 【補足】以下 read* は、モデルから来た unknown 型の引数を型安全に読み出すバリデーターの群。
// 型が違えば ToolInputError を投げ、任意項目が無ければ undefined を返す。文字列は前後の空白を除去し、
// 空文字列は「未指定」とみなす。
function readString(args: Record<string, unknown>, key: string): string {
  const value = readOptionalString(args, key);
  if (value === undefined) {
    throw new ToolInputError(`${key} is required.`);
  }
  return value;
}

function readOptionalString(
  args: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = args[key];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') {
    throw new ToolInputError(`${key} must be a string.`);
  }
  return value.trim() === '' ? undefined : value.trim();
}

/**
 * Read `mute_expire_at`: an explicit empty string is meaningful ("lift the
 * mute now" for op=del), so it must reach the platform instead of being
 * collapsed into an omitted field.
 *
 * 日本語
 * `mute_expire_at` を読む: 明示的な空文字列には意味がある（op=del で「今すぐミュートを解除」）ので、
 * 省略されたフィールドとして潰さずに、そのままプラットフォームに届けなければならない。
 */
function readOptionalExpiry(
  args: Record<string, unknown>,
  key: string,
): string | undefined {
  if (args[key] === '') return '';
  return readOptionalString(args, key);
}

function readStringArray(
  args: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new ToolInputError(`${key} must be an array of strings.`);
  }
  return value.map((item) => {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new ToolInputError(`${key} entries must be non-empty strings.`);
    }
    return item.trim();
  });
}

function readOptionalBoolean(
  args: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    throw new ToolInputError(`${key} must be a boolean.`);
  }
  return value;
}

function readOptionalInteger(
  args: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ToolInputError(`${key} must be an integer.`);
  }
  return value;
}

/** Page sizes the platform caps; rejecting them here saves a round trip. （プラットフォームが上限を設けているページサイズ。ここで拒否すれば往復通信を 1 回省ける） */
function readPageSize(
  args: Record<string, unknown>,
  key: string,
  max: number,
): number | undefined {
  const value = readOptionalInteger(args, key);
  if (value === undefined) return undefined;
  if (value < 1 || value > max) {
    throw new ToolInputError(`${key} must be between 1 and ${max}.`);
  }
  return value;
}

function assertMaxEntries(
  values: string[] | undefined,
  max: number,
  key: string,
): void {
  if (values && values.length > max) {
    throw new ToolInputError(`${key} accepts at most ${max} entries.`);
  }
}

// 【補足】`[...value].length` はコードポイント単位の文字数（サロゲートペアを 1 文字と数える）。
function assertMaxChars(
  value: string | undefined,
  max: number,
  key: string,
): void {
  if (value !== undefined && [...value].length > max) {
    throw new ToolInputError(`${key} accepts at most ${max} characters.`);
  }
}

// 【補足】ジェネリクス `<T extends string>` により、allowed に渡した文字列リテラルのユニオン型
// （例: 'add' | 'del'）が戻り値の型になる。`as T` は includes() で検証済みなので安全なキャスト。
function readEnum<T extends string>(
  args: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T {
  const value = readOptionalEnum(args, key, allowed);
  if (value === undefined) {
    throw new ToolInputError(`${key} is required.`);
  }
  return value;
}

function readOptionalEnum<T extends string>(
  args: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const value = readOptionalString(args, key);
  if (value === undefined) return undefined;
  if (!allowed.includes(value as T)) {
    throw new ToolInputError(`${key} must be one of: ${allowed.join(', ')}.`);
  }
  return value as T;
}

function encodePart(value: string): string {
  return encodeURIComponent(value);
}

// 【補足】レスポンスをモデルに見せる文字列に変換する。循環参照等で JSON.stringify が失敗したら String() に頼る。
function stringify(data: unknown): string {
  if (data === undefined) return '{}';
  if (typeof data === 'string') return data;
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}
