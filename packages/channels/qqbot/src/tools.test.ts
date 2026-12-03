// 【補足】このファイルの役割: QQ ボットの「グループ管理（moderation）ツール群」のユニットテスト。
// buildModerationTools()（./moderation-tools.ts）は、AI エージェント（LLM）が Tool Calling で呼び出せる
// qq_recall_message（メッセージ撤回）、qq_set_mute（ミュート）、qq_kick_member（メンバー除名）などの
// ツール定義（名前・説明文・JSON Schema・handler）を返す。実運用では QQChannel.ts がこれを呼び、
// 実際の QQ REST API 呼び出しや「最近のメンバー発言の追跡」を deps として注入する。
// このテストでは deps をすべて偽物（スタブ）に差し替え、次の点を検証する:
//   1. ツールの一覧・スキーマ・説明文がモデルにとって正しい内容になっているか
//   2. 引数の検証（不正値・未知の引数・上限超過）で API を呼ばずにエラーを返すか
//   3. 正しい引数のとき、期待どおりの HTTP メソッド・パス・ボディで request() が呼ばれるか
//   4. QQ プラットフォームのエラーコードを、モデルが次の行動を判断できる説明文に変換するか
import { describe, it, expect, vi } from 'vitest';
import {
  buildModerationTools,
  type ModerationApiResult,
  type ModerationToolDeps,
} from './moderation-tools.js';

// 【補足】偽の request() が受け取った呼び出し内容の記録。テストはこれを見て
// 「どの HTTP メソッド・パス・ボディで QQ API を叩こうとしたか」を検証する（実通信はしない）。
interface Recorded {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}

// 【補足】テスト用のハーネス（組み立て関数）。既定の偽 deps でツール群を構築し、
// テストごとに必要な依存だけ overrides で差し替えられるようにする。
// - 既定では resolveChat がグループチャット 'G123' を返す（＝グループ内で呼ばれた想定）。
// - request() は実際の HTTP 通信をせず、呼び出し内容を calls に記録して固定の response を返す。
//   第 2 引数 response を変えると、プラットフォームの失敗応答（エラーコード付き）を再現できる。
// - dropRecentMessage() の呼び出しは dropped に、log() の出力は logs に記録する。
// - 戻り値の call(name, args, sessionId) は、ツール名で handler を探して実行するヘルパー。
//   `...overrides` はスプレッド構文で、同名キーを後勝ちで上書きする（Java のビルダーで一部だけ設定するイメージ）。
// `Partial<T>` は T の全プロパティを省略可能にした型（TypeScript のユーティリティ型）。
function harness(
  overrides: Partial<ModerationToolDeps> = {},
  response: ModerationApiResult = { ok: true, status: 200, data: {} },
) {
  const calls: Recorded[] = [];
  const logs: string[] = [];
  const dropped: Array<{ chatId: string; messageId: string }> = [];
  const deps: ModerationToolDeps = {
    resolveChat: () => ({ chatId: 'G123', isGroup: true }),
    memberRecallDisabled: false,
    currentSenderId: () => undefined,
    recentMemberMessage: () => undefined,
    dropRecentMessage: (chatId, messageId) => {
      dropped.push({ chatId, messageId });
    },
    request: async (input) => {
      calls.push(input as Recorded);
      return response;
    },
    log: (message) => logs.push(message),
    ...overrides,
  };
  const tools = buildModerationTools(deps);
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const call = async (
    name: string,
    args: Record<string, unknown> = {},
    sessionId = 'S1',
  ) => {
    const tool = byName.get(name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.handler(args, { sessionId });
  };
  return { tools, byName, call, calls, logs, dropped };
}

// 【補足】ツールの handler は成功時に文字列、失敗時に `{ text, isError: true }` 形式のオブジェクトを返す。
// textOf() はどちらの形でも本文テキストを取り出し、isError() はエラー結果かどうかを判定する。
function textOf(result: unknown): string {
  return typeof result === 'string'
    ? result
    : (result as { text: string }).text;
}

function isError(result: unknown): boolean {
  return (
    typeof result === 'object' &&
    result !== null &&
    (result as { isError?: boolean }).isError === true
  );
}

// 【補足】ツール定義そのもの（名前・入力スキーマ・説明文）の検証。
// モデルはこの定義だけを見てツールを選び引数を組み立てるため、ここが崩れると誤用につながる。
describe('buildModerationTools', () => {
  // 【補足】全 18 ツールが重複なく、決まった順序で公開されることを確認する。
  // ツール名の重複があるとモデル側でどちらが呼ばれるか曖昧になるため、Set のサイズで重複を検出する。
  it('exposes the full group-management surface once each', () => {
    const { tools } = harness();
    const names = tools.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual([
      'qq_recall_message',
      'qq_get_group_info',
      'qq_get_bot_state',
      'qq_list_join_requests',
      'qq_review_join_request',
      'qq_get_mute_status',
      'qq_set_mute',
      'qq_list_join_approval_strategies',
      'qq_create_join_approval_strategy',
      'qq_update_join_approval_strategy',
      'qq_delete_join_approval_strategy',
      'qq_execute_join_approval_strategy',
      'qq_set_join_approval_whitelist',
      'qq_list_group_members',
      'qq_get_group_member',
      'qq_kick_member',
      'qq_list_member_blacklist',
      'qq_update_member_blacklist',
    ]);
  });

  // 【補足】すべてのツールの入力スキーマが JSON Schema の object 型で、説明文が空でないこと。
  // LLM のツール呼び出し（function calling）は object 型の引数スキーマを前提としている。
  it('every tool declares a JSON-schema object input', () => {
    for (const tool of harness().tools) {
      expect(tool.inputSchema).toMatchObject({ type: 'object' });
      expect(tool.description.length).toBeGreaterThan(0);
    }
  });

  // 【補足】additionalProperties: false（スキーマにない引数を許さない）が全ツールに付いていること、
  // および先頭ツール qq_recall_message が message_id / member_openid の 2 引数を宣言していることを確認する。
  // `tool!` の `!` は非 null アサーション（「undefined ではない」とコンパイラに伝えるだけで実行時チェックはしない）。
  it('declares additionalProperties false and the argument properties the model calls with', () => {
    for (const tool of harness().tools) {
      expect(tool.inputSchema).toMatchObject({
        additionalProperties: false,
      });
    }
    const tool = harness().tools[0];
    const properties = (
      tool!.inputSchema as { properties?: Record<string, unknown> }
    ).properties;
    expect(properties).toHaveProperty('message_id');
    expect(properties).toHaveProperty('member_openid');
  });

  // 【補足】撤回ツールの説明文の文言チェック。モデルに「対象の指定が必須（暗黙の対象はない）」
  // 「ボット自身のメッセージは撤回しない」ことを伝え、かつ「2 分以内」のような撤回期限を断言しないこと。
  // 【推測】実際の撤回可能期限はプラットフォーム側で決まり固定値ではないため、誤った期限をモデルに教えないようにしている。
  it('tells the model a target is required and never claims a time limit', () => {
    const description = harness().tools[0]!.description;
    expect(description).toContain('requires a target');
    expect(description).toContain('There is no implicit target');
    expect(description).toContain("never recalls the bot's own messages");
    expect(description).toContain('allowMention');
    expect(description).not.toMatch(/2.minute|two.minute/i);
  });
});

// 【補足】メッセージ撤回ツール qq_recall_message の振る舞い。
// 対象の決め方は 2 通り: (a) message_id を明示する、(b) member_openid を渡し、そのメンバーの
// 「まだ追跡中の最新メッセージ」（recentMemberMessage）を撤回する。誤って別人の発言を消さないための
// 安全策（対象必須・直接チャット不可・依頼者本人の発言のみ等）が主な検証対象。
describe('qq_recall_message', () => {
  // 【補足】対象を何も指定しない呼び出しはエラーにし、API は一切呼ばない（calls が 0 件）。
  // 「直前のメッセージを勝手に撤回する」ような暗黙の対象選択をしないことを保証する。
  it('rejects a call that names no target', async () => {
    const { call, calls } = harness();
    const result = await call('qq_recall_message');
    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('needs a target');
    expect(textOf(result)).toContain('member_openid');
    expect(textOf(result)).toContain('message_id');
    expect(textOf(result)).toContain('no implicit target');
    expect(calls).toHaveLength(0);
  });

  // 【補足】member_openid 指定時、追跡中の最新メッセージ（ここでは 'M-MEMBER'）に対して
  // DELETE /v2/groups/{groupId}/messages/{messageId} を送ることを確認する。
  it("recalls a member's most recent tracked message", async () => {
    const { call, calls } = harness({
      recentMemberMessage: () => 'M-MEMBER',
    });
    await call('qq_recall_message', { member_openid: 'A'.repeat(32) });
    expect(calls[0]).toEqual({
      method: 'DELETE',
      path: '/v2/groups/G123/messages/M-MEMBER',
    });
  });

  // 【補足】message_id が明示されていれば、追跡中のメッセージより明示 ID を優先して撤回する。
  it('uses the explicit message id first', async () => {
    const { call, calls } = harness({
      recentMemberMessage: () => 'M-MEMBER',
    });
    await call('qq_recall_message', { message_id: 'M-EXPLICIT' });
    expect(calls[0]).toEqual({
      method: 'DELETE',
      path: '/v2/groups/G123/messages/M-EXPLICIT',
    });
  });

  // 【補足】直接チャット（DM、isGroup: false）では、ID を明示しても撤回を拒否する。
  // 説明文が「ボット自身のメッセージ」に触れていることから、DM で撤回できるのはボット自身の発言だけで、
  // このツールの対象外であることをモデルに伝える狙いと読める。
  it('rejects every direct-chat call, even with an explicit id', async () => {
    const { call, calls } = harness({
      resolveChat: () => ({ chatId: 'U9', isGroup: false }),
    });
    const result = await call('qq_recall_message', { message_id: 'M-DM' });
    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('does not support direct chats');
    expect(textOf(result)).toContain("bot's own messages");
    expect(calls).toHaveLength(0);
  });

  // 【補足】DM で対象なしの場合も、「対象がない」より先に「DM は非対応」として拒否されること。
  it('rejects a direct-chat call that names no target', async () => {
    const { call, calls } = harness({
      resolveChat: () => ({ chatId: 'U9', isGroup: false }),
    });
    const result = await call('qq_recall_message');
    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('direct chat');
    expect(calls).toHaveLength(0);
  });

  // 【補足】メンバーの追跡中メッセージが無い場合（既定の recentMemberMessage は undefined を返す）、
  // 理由（チャットごとの履歴上限・ボットに配信されなかったメッセージ等）を説明するエラーを返す。
  // ここでも「2 分」といった期限には言及しないこと。
  it('reports when a member has no tracked message', async () => {
    const { call, calls } = harness();
    const result = await call('qq_recall_message', {
      member_openid: 'A'.repeat(32),
    });
    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('still tracked');
    expect(textOf(result)).toContain('per-chat history');
    expect(textOf(result)).toContain('never delivered to the bot');
    expect(textOf(result)).not.toMatch(/2.minute/i);
    expect(calls).toHaveLength(0);
  });

  // 【補足】設定 moderationRecallWindowMs が 0（メッセージを追跡しない）だと memberRecallDisabled が true になり、
  // member_openid による撤回は不可。その場合は「運用者に message_id を聞く」よう案内し、
  // モデル自身が message_id を推測して渡すよう促す文言（'pass message_id explicitly instead'）は出さない。
  it('rejects member_openid when member-targeted recall is disabled', async () => {
    const { call, calls } = harness({ memberRecallDisabled: true });
    const result = await call('qq_recall_message', {
      member_openid: 'A'.repeat(32),
    });
    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('moderationRecallWindowMs is 0');
    expect(textOf(result)).toContain('ask the operator for the message_id');
    expect(textOf(result)).not.toContain('pass message_id explicitly instead');
    expect(calls).toHaveLength(0);
  });

  // 【補足】権限チェック: 現在のターンがメンバー 'REQUESTER' 由来のとき、別メンバー 'OTHER' の発言は撤回できない。
  // 一般メンバーがボットを使って他人の発言を消す、という悪用を防ぐ。API 呼び出しも追跡リストの削除も起きないこと。
  it('refuses to recall another member’s message for the requester', async () => {
    const { call, calls, dropped } = harness({
      currentSenderId: () => 'REQUESTER',
      recentMemberMessage: () => 'M-MEMBER',
    });
    const result = await call('qq_recall_message', {
      member_openid: 'OTHER',
    });
    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain("sender's own message");
    expect(textOf(result)).toContain('REQUESTER');
    expect(calls).toHaveLength(0);
    expect(dropped).toHaveLength(0);
  });

  // 【補足】上の拒否ケースの裏返し。(1) メンバー本人が自分の発言を撤回するのは許可、
  // (2) メンバー由来でないターン（currentSenderId が undefined ＝運用者・ループ等）なら任意のメンバーを対象にできる。
  it('allows a member to recall their own message and an operator turn to target a member', async () => {
    const own = harness({
      currentSenderId: () => 'M1',
      recentMemberMessage: () => 'M-OWN',
    });
    await own.call('qq_recall_message', { member_openid: 'M1' });
    expect(own.calls[0]?.path).toBe('/v2/groups/G123/messages/M-OWN');

    const operator = harness({
      currentSenderId: () => undefined,
      recentMemberMessage: () => 'M-MEMBER',
    });
    await operator.call('qq_recall_message', { member_openid: 'OTHER' });
    expect(operator.calls[0]?.path).toBe('/v2/groups/G123/messages/M-MEMBER');
  });

  // 【補足】メンバー指定の撤回が無効でも、message_id を明示した撤回は引き続き動くこと。
  it('still recalls an explicit id when member-targeted recall is disabled', async () => {
    const { call, calls } = harness({ memberRecallDisabled: true });
    const result = await call('qq_recall_message', {
      message_id: 'M-EXPLICIT',
    });
    expect(isError(result)).toBe(false);
    expect(calls[0]).toEqual({
      method: 'DELETE',
      path: '/v2/groups/G123/messages/M-EXPLICIT',
    });
  });

  // 【補足】対象チャットは呼び出し元セッション ID（既定 'S1'）から resolveChat() で解決されること。
  // vi.fn() はモック関数（Mockito の mock に相当）で、呼び出し引数を後から検証できる。
  it('resolves the chat bound to the calling session', async () => {
    const resolveChat = vi.fn(() => ({ chatId: 'G123', isGroup: true }));
    const { call } = harness({ resolveChat });
    await call('qq_recall_message', { message_id: 'M1' });
    expect(resolveChat).toHaveBeenCalledWith('S1');
  });

  // 【補足】モデルが型を間違えた（数値の message_id）場合、例外で落ちずにツールエラーとして返し、
  // モデルが自分で引数を直せるようにする。
  it('rejects a non-string message id as a tool error', async () => {
    const { call, calls } = harness();
    const result = await call('qq_recall_message', { message_id: 123 });
    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('message_id must be a string');
    expect(calls).toHaveLength(0);
  });

  // 【補足】引数名の打ち間違い（member_openid ではなく openid）を無視すると「対象なし」扱いになり、
  // 誤ったメッセージを撤回しかねない。未知の引数は明示的にエラーにすることを確認する。
  it('rejects an unrecognized argument instead of falling back to the implicit target', async () => {
    const { call, calls } = harness({
      recentMemberMessage: () => 'M-MEMBER',
    });
    const result = await call('qq_recall_message', { openid: 'A'.repeat(32) });
    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('Unrecognized argument');
    expect(textOf(result)).toContain('openid');
    expect(calls).toHaveLength(0);
  });

  // 【補足】撤回成功後は、追跡用のリング（循環バッファ。QQChannel.ts が保持）からそのメッセージを除く。
  // こうしないと次の撤回依頼でも同じ（既に消えた）メッセージが選ばれてしまう。
  it('drops the recalled message from the ring after a successful call', async () => {
    const { call, dropped } = harness({
      recentMemberMessage: () => 'M-MEMBER',
    });
    await call('qq_recall_message', { member_openid: 'A'.repeat(32) });
    expect(dropped).toEqual([{ chatId: 'G123', messageId: 'M-MEMBER' }]);
  });

  // 【補足】プラットフォームが明確に失敗を返した場合（HTTP 500・コード 50065001「撤回失敗」）は
  // メッセージがまだ残っているので、再試行できるよう追跡リストから外さない。
  it('keeps the target when the platform call failed, so it can be retried', async () => {
    const { call, dropped } = harness(
      { recentMemberMessage: () => 'M-MEMBER' },
      { ok: false, status: 500, code: 50065001, message: '撤回失败' },
    );
    await call('qq_recall_message', { member_openid: 'A'.repeat(32) });
    expect(dropped).toHaveLength(0);
  });

  it('drops the target when the platform call never completed', async () => {
    // No platform verdict: the id may or may not be gone, so a later recall
    // must resolve the previous message instead of retrying this one.
    //
    // 日本語
    // プラットフォームからの判定（成否）が得られていない: その ID は消えたかもしれないし残っているかもしれない。
    // そのため、次の撤回では同じメッセージを再試行するのではなく、1 つ前のメッセージに解決しなければならない。
    // 【補足】status: 0 は「通信が完了しなかった（タイムアウト・中断など）」を表す。手順:
    //   1. 1 回目: 最新 'M2' を対象に呼ぶが中断（aborted）→ 'M2' は追跡リストから外され、
    //      結果には「message_id="M2" で再試行して」という案内が含まれる。
    //   2. 2 回目: 同じメンバー指定で呼ぶと、今度は 1 つ前の 'M1' が対象になり撤回成功。
    // 同じ M2 を何度も狙い続けるより、曖昧な M2 は message_id 明示で扱わせる方が安全という設計。
    const requests: Recorded[] = [];
    let attempt = 0;
    const { call, dropped } = harness({
      recentMemberMessage: () => (attempt === 0 ? 'M2' : 'M1'),
      request: async (input) => {
        requests.push(input as Recorded);
        attempt += 1;
        return attempt === 1
          ? { ok: false, status: 0, message: 'The operation was aborted' }
          : { ok: true, status: 204, data: undefined };
      },
    });
    const first = await call('qq_recall_message', {
      member_openid: 'A'.repeat(32),
    });
    expect(textOf(first)).toContain('message_id="M2"');
    expect(dropped).toEqual([{ chatId: 'G123', messageId: 'M2' }]);

    const second = await call('qq_recall_message', {
      member_openid: 'A'.repeat(32),
    });
    expect(second).toBe('Message recalled (M1).');
    expect(requests[1]?.path).toBe('/v2/groups/G123/messages/M1');
  });
});

// 【補足】QQ オープンプラットフォームのエラーコードを、モデル向けの説明文に変換する処理の検証（撤回ツールで確認）。
// 生のコードと中国語メッセージ（例: '应用无接口访问权限' = アプリにこの API の権限がない）だけでは
// モデルが次に何をすべきか判断できないため、意味のある英語の説明に置き換えている。
describe('platform failure mapping', () => {
  // 【補足】11253: この API は許可リスト（allowlist）登録済みのボットアプリしか使えない。
  it('maps 11253 to the allowlist explanation', async () => {
    const { call } = harness(
      {},
      {
        ok: false,
        status: 403,
        code: 11253,
        message: '应用无接口访问权限',
      },
    );
    const result = await call('qq_recall_message', { message_id: 'M1' });
    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('allowlist-only');
    expect(textOf(result)).toContain('11253');
  });

  // 【補足】40062003（操作権限なし）: ボットがグループ管理者でない。撤回ツールでは
  // 「一般メンバー（ordinary member）」には触れない（グループ管理系ツール版との違いは後述のテスト参照）。
  it('maps 40062003 to the group-admin explanation', async () => {
    const { call } = harness(
      {},
      {
        ok: false,
        status: 403,
        code: 40062003,
        message: '无操作权限',
      },
    );
    const result = await call('qq_recall_message', { message_id: 'M1' });
    expect(textOf(result)).toContain('group admin');
    expect(textOf(result)).not.toContain('ordinary member');
  });

  // 【補足】40064004（撤回期限超過）: 「もう撤回できない」と伝えるが、具体的な期限（2 分等）は書かない。
  it('maps 40064004 to a no-longer-recallable explanation', async () => {
    const { call } = harness(
      {},
      {
        ok: false,
        status: 403,
        code: 40064004,
        message: '已超出消息撤回时限',
      },
    );
    const result = textOf(
      await call('qq_recall_message', { message_id: 'M1' }),
    );
    expect(result).toContain('can no longer be recalled');
    expect(result).not.toMatch(/2.minute/i);
  });

  // 【補足】既知のコードに当てはまらない失敗は、HTTP ステータスと元メッセージをそのまま含めて返す（情報を捨てない）。
  it('keeps the raw status and message for unknown failures', async () => {
    const { call } = harness(
      {},
      {
        ok: false,
        status: 500,
        message: 'boom',
      },
    );
    const result = textOf(
      await call('qq_recall_message', { message_id: 'M1' }),
    );
    expect(result).toContain('HTTP 500');
    expect(result).toContain('boom');
  });

  // 【補足】50065001（撤回失敗・一時的）: 「再試行して安全」と伝え、対象 ID（M1）も含めて再試行しやすくする。
  it('maps 50065001 to the retry explanation', async () => {
    const { call } = harness(
      {},
      {
        ok: false,
        status: 500,
        code: 50065001,
        message: '撤回失败',
      },
    );
    const result = textOf(
      await call('qq_recall_message', { message_id: 'M1' }),
    );
    expect(result).toContain('50065001');
    expect(result).toContain('safe to retry');
    expect(result).toContain('M1');
  });

  // 【補足】status: 0（接続リセット等でプラットフォームに届かなかった）の場合は「完了しなかった」と報告する。
  it('reports a call that never reached the platform without a status', async () => {
    const { call } = harness(
      {},
      {
        ok: false,
        status: 0,
        message: 'connection reset',
      },
    );
    const result = textOf(
      await call('qq_recall_message', { message_id: 'M1' }),
    );
    expect(result).toContain('did not complete');
    expect(result).toContain('connection reset');
  });
});

// 【補足】撤回ツールが組み立てる HTTP リクエストの形とログ出力の検証。
describe('request shapes', () => {
  // 【補足】セキュリティ: ID は URL エンコード（encodeURIComponent 相当）してパスに埋め込む。
  // 'a/../b' のような値で別の API パスに抜け出す（パストラバーサル）のを防ぐ。'/' は %2F になる。
  it('encodes ids so a crafted value cannot escape its path segment', async () => {
    const { call, calls } = harness();
    await call('qq_recall_message', { message_id: 'a/../b' });
    expect(calls[0]?.path).toBe('/v2/groups/G123/messages/a%2F..%2Fb');
  });

  // 【補足】運用時の追跡用に、ツール名・結果・解決した対象（チャット/メッセージ）と解決方法（via）をログに残すこと。
  it('logs each call outcome with the tool name and the resolved target', async () => {
    const { call, logs } = harness();
    await call('qq_recall_message', { message_id: 'M1' });
    expect(logs.join('\n')).toContain('qq_recall_message ok');
    expect(logs.join('\n')).toContain('target=G123/M1 via=message_id');
  });
});

// 【補足】「グループ単位」のツールに対するガード（前提条件チェック）の検証。
describe('group-scoped guards', () => {
  // 【補足】DM セッションからグループ管理ツール（ここでは除名）を呼んでも API は呼ばずにエラーにする。
  it('rejects group tools in a direct-message session', async () => {
    const { call, calls } = harness({
      resolveChat: () => ({ chatId: 'U9', isGroup: false }),
    });
    const result = await call('qq_kick_member', { member_openid: 'M1' });
    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('only applies to a group chat');
    expect(calls).toHaveLength(0);
  });

  // 【補足】セッションにまだチャットが紐付いていない（resolveChat が undefined）場合もエラーにする。
  it('rejects group tools before the session has a chat binding', async () => {
    const { call, calls } = harness({ resolveChat: () => undefined });
    const result = await call('qq_get_bot_state');
    expect(isError(result)).toBe(true);
    expect(calls).toHaveLength(0);
  });

  // 【補足】一方、入会承認ストラテジー（join approval strategy）はボット全体の設定なので、
  // チャットの紐付けが無くても実行できる（パスに groupId を含まない）。
  it('lets bot-scoped strategy tools run without a chat binding', async () => {
    const { call, calls } = harness({ resolveChat: () => undefined });
    await call('qq_list_join_approval_strategies');
    expect(calls[0]).toEqual({
      method: 'GET',
      path: '/v2/groups/join_approval_strategy',
    });
  });

  // 【補足】グループ管理ツールも、呼び出し元セッション 'S1' のチャットを対象にすること。
  // 1 セッションが複数チャットを扱う場合に、別グループを誤操作しないための前提。
  it('binds each call to the chat of the calling session', async () => {
    const resolveChat = vi.fn(() => ({ chatId: 'G123', isGroup: true }));
    const { call } = harness({ resolveChat });
    await call('qq_get_group_info');
    expect(resolveChat).toHaveBeenCalledWith('S1');
  });
});

// 【補足】グループ管理系ツールでも同じエラーコード変換が効くことの検証。
describe('platform failure mapping for the group tools', () => {
  // 【補足】11253（許可リスト限定の API）は除名ツールでも同じ説明になる。
  it('maps 11253 to the allowlist explanation', async () => {
    const { call } = harness(
      {},
      {
        ok: false,
        status: 403,
        code: 11253,
        message: '应用无接口访问权限',
      },
    );
    const result = await call('qq_kick_member', { member_openid: 'M1' });
    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('allowlist-only');
    expect(textOf(result)).toContain('11253');
  });

  // 【補足】ミュート等では 40062003 の説明に「対象が一般メンバーである必要」（管理者・オーナーは操作不可）も含める。
  // 撤回ツール版（ordinary member に触れない）との違いを確認している。
  it('maps 40062003 to the admin and ordinary-member explanation', async () => {
    const { call } = harness(
      {},
      {
        ok: false,
        status: 403,
        code: 40062003,
        message: '无操作权限',
      },
    );
    const result = textOf(
      await call('qq_set_mute', { member_openid: 'M1', op: 'add' }),
    );
    expect(result).toContain('group admin');
    expect(result).toContain('ordinary member');
  });
});

// 【補足】各グループ管理ツールが、QQ API 仕様どおりのメソッド・パス・ボディを組み立てるかの検証と、
// プラットフォームの文書化された上限（件数・文字数）をクライアント側で先に弾く検証。
// 上限超過を事前に弾くことで、無駄な API 呼び出しと分かりにくいサーバーエラーを避ける。
describe('group-management request shapes', () => {
  // 【補足】グループ情報・ボット状態の取得は、いずれも /v2/groups/{groupId}/... のパスを使う。
  it('get group info and bot state use the group path', async () => {
    const { call, calls } = harness();
    await call('qq_get_group_info');
    await call('qq_get_bot_state');
    expect(calls.map((entry) => entry.path)).toEqual([
      '/v2/groups/G123/info',
      '/v2/groups/G123/bot_state',
    ]);
  });

  // 【補足】ページング（cursor / limit）は GET のクエリパラメーターとして付与される。
  it('passes pagination as query parameters', async () => {
    const { call, calls } = harness();
    await call('qq_list_join_requests', { cursor: 'C1', limit: 10 });
    expect(calls[0]).toEqual({
      method: 'GET',
      path: '/v2/groups/G123/join_request_list?cursor=C1&limit=10',
    });
  });

  // 【補足】入会申請の審査: 対象メンバーはパスに、op（承認/拒否）と任意項目（拒否理由・ブラックリスト追加など）はボディに入る。
  it('reviews a join request with op and optional fields', async () => {
    const { call, calls } = harness();
    await call('qq_review_join_request', {
      member_openid: 'M1',
      op: 'decline',
      join_request_id: 'JR1',
      reject_reason: 'spam',
      add_to_member_blacklist: true,
    });
    expect(calls[0]).toEqual({
      method: 'POST',
      path: '/v2/groups/G123/approval_join_request/M1',
      body: {
        op: 'decline',
        join_request_id: 'JR1',
        reject_reason: 'spam',
        add_to_member_blacklist: true,
      },
    });
  });

  // 【補足】op が許可された値でない（'maybe'）場合はエラーにし、API を呼ばない。
  it('requires an approval op', async () => {
    const { call, calls } = harness();
    const result = await call('qq_review_join_request', {
      member_openid: 'M1',
      op: 'maybe',
    });
    expect(isError(result)).toBe(true);
    expect(calls).toHaveLength(0);
  });

  // 【補足】qq_set_mute には「単一メンバー形式」（member_openid + op）と「一括形式」（members 配列）がある。
  // API には常に members 配列として送るため、単一形式も 1 要素の配列に変換されることを確認する。
  it('sets a single member mute with an expiry', async () => {
    const { call, calls } = harness();
    await call('qq_set_mute', {
      member_openid: 'M1',
      op: 'add',
      mute_expire_at: '2026-08-05T11:23:05+08:00',
    });
    expect(calls[0]).toEqual({
      method: 'POST',
      path: '/v2/groups/G123/restrict_chat_setting',
      body: {
        members: [
          {
            op: 'add',
            member_openid: 'M1',
            mute_expire_at: '2026-08-05T11:23:05+08:00',
          },
        ],
      },
    });
  });

  // 【補足】期限（mute_expire_at）を省略した場合は、ボディにもキー自体を含めない（一括形式と同じ扱い）。
  it('forwards a single-member mute without an expiry, like the bulk form', async () => {
    const { call, calls } = harness();
    await call('qq_set_mute', { member_openid: 'M1', op: 'add' });
    expect(calls[0]?.body).toEqual({
      members: [{ op: 'add', member_openid: 'M1' }],
    });
  });

  // 【補足】一括形式はそのまま転送されるが、1 回あたり 20 名を超えるとエラー。
  // Array.from({ length: 21 }, fn) は長さ 21 の配列をファクトリ関数で生成するイディオム。
  it('accepts the bulk mute form and rejects more than 20 members', async () => {
    const { call, calls } = harness();
    await call('qq_set_mute', {
      members: [{ op: 'del', member_openid: 'M1' }],
    });
    expect(calls[0]?.body).toEqual({
      members: [{ op: 'del', member_openid: 'M1' }],
    });
    const tooMany = await call('qq_set_mute', {
      members: Array.from({ length: 21 }, (_, index) => ({
        op: 'del',
        member_openid: `M${index}`,
      })),
    });
    expect(textOf(tooMany)).toContain('At most 20');
  });

  // 【補足】入会承認ストラテジーの作成。モデルからは group_ids を文字列で受け取るが、
  // QQ API は uint64 の数値を期待するため、JSON の数値（123456）に変換して送る。
  it('creates a strategy with group_ids as numbers', async () => {
    const { call, calls } = harness();
    await call('qq_create_join_approval_strategy', {
      group_ids: ['123456'],
      is_enable: 'off',
      remark: 'class group',
    });
    expect(calls[0]).toEqual({
      method: 'POST',
      path: '/v2/groups/join_approval_strategy',
      body: {
        group_ids: [123456],
        is_enable: 'off',
        remark: 'class group',
      },
    });
  });

  // 【補足】対象グループの指定方法は group_ids（グループ番号）と group_openids（openid）の「ちょうど一方」。
  // 両方なし・両方ありのどちらもエラーにする。
  it('rejects a strategy with both or neither group selector', async () => {
    const { call, calls } = harness();
    expect(
      textOf(await call('qq_create_join_approval_strategy', {})),
    ).toContain('exactly one of');
    expect(
      textOf(
        await call('qq_create_join_approval_strategy', {
          group_ids: ['1'],
          group_openids: ['A'.repeat(32)],
        }),
      ),
    ).toContain('exactly one of');
    expect(calls).toHaveLength(0);
  });

  // 【補足】プラットフォームが文書化している上限をまとめて確認:
  //   - 入会申請一覧の limit は 1〜50、ブラックリスト一覧の limit は 1〜100
  //   - ストラテジーの group_ids は最大 100 件
  //   - remark（備考）は作成・更新とも最大 255 文字
  // いずれも API を呼ぶ前に弾かれる（最後に calls が 0 件であることを確認）。
  it('caps the client-side limits the platform documents', async () => {
    const { call, calls } = harness();
    expect(
      textOf(await call('qq_list_join_requests', { limit: 51 })),
    ).toContain('between 1 and 50');
    expect(
      textOf(await call('qq_list_member_blacklist', { limit: 101 })),
    ).toContain('between 1 and 100');
    expect(
      textOf(
        await call('qq_create_join_approval_strategy', {
          group_ids: Array.from({ length: 101 }, (_, i) => String(i + 1)),
        }),
      ),
    ).toContain('at most 100 entries');
    expect(
      textOf(
        await call('qq_create_join_approval_strategy', {
          group_ids: ['1'],
          remark: 'x'.repeat(256),
        }),
      ),
    ).toContain('at most 255 characters');
    expect(
      textOf(
        await call('qq_update_join_approval_strategy', {
          strategy_id: 'st_1',
          remark: 'x'.repeat(256),
        }),
      ),
    ).toContain('at most 255 characters');
    expect(calls).toHaveLength(0);
  });

  // 【補足】JavaScript の number は倍精度浮動小数点なので、Number.MAX_SAFE_INTEGER（約 9×10^15）を
  // 超える整数は丸められて別のグループ番号になってしまう（Java の long とは異なる）。
  // 16 桁の値はその危険があるため、変換せずにエラーにすることを確認する。
  it('rejects a group number too long to survive a JSON number', async () => {
    const { call, calls } = harness();
    const result = await call('qq_create_join_approval_strategy', {
      group_ids: ['9999999999999999'],
    });
    expect(textOf(result)).toContain('is not a QQ group number');
    expect(calls).toHaveLength(0);
  });

  // 【補足】ストラテジーの更新は PATCH。group_action（対象グループの追加/削除）がボディに入る。
  it('updates a strategy through PATCH with a group action', async () => {
    const { call, calls } = harness();
    await call('qq_update_join_approval_strategy', {
      strategy_id: 'st_1',
      group_action: { op: 'add', group_openids: ['A'.repeat(32)] },
    });
    expect(calls[0]).toEqual({
      method: 'PATCH',
      path: '/v2/groups/join_approval_strategy/st_1',
      body: { group_action: { op: 'add', group_openids: ['A'.repeat(32)] } },
    });
  });

  // 【補足】更新項目が 1 つもない PATCH は意味がないのでエラーにする。
  it('rejects an update with no fields', async () => {
    const { call, calls } = harness();
    expect(
      textOf(
        await call('qq_update_join_approval_strategy', {
          strategy_id: 'st_1',
        }),
      ),
    ).toContain('Provide at least one of');
    expect(calls).toHaveLength(0);
  });

  // 【補足】削除は DELETE {id}、実行は POST {id}/execute と、別々のエンドポイントを使う。
  it('deletes and executes strategies on their own paths', async () => {
    const { call, calls } = harness();
    await call('qq_delete_join_approval_strategy', { strategy_id: 'st_1' });
    await call('qq_execute_join_approval_strategy', { strategy_id: 'st_1' });
    expect(calls).toEqual([
      { method: 'DELETE', path: '/v2/groups/join_approval_strategy/st_1' },
      {
        method: 'POST',
        path: '/v2/groups/join_approval_strategy/st_1/execute',
      },
    ]);
  });

  // 【補足】group_ids とは逆に、ホワイトリストのユーザー番号は文字列のまま送る（20 桁でも精度を失わない）。
  // 1 回あたりの上限は 10000 件。
  it('keeps whitelist numbers as strings and caps the batch', async () => {
    const { call, calls } = harness();
    await call('qq_set_join_approval_whitelist', {
      strategy_id: 'st_1',
      op: 'add',
      whitelist_users: ['12345678901234567890'],
    });
    expect(calls[0]).toEqual({
      method: 'POST',
      path: '/v2/groups/join_approval_strategy/st_1/whitelist_users',
      body: { op: 'add', whitelist_users: ['12345678901234567890'] },
    });
    const tooMany = await call('qq_set_join_approval_whitelist', {
      strategy_id: 'st_1',
      op: 'add',
      whitelist_users: Array.from({ length: 10001 }, (_, i) => String(i)),
    });
    expect(textOf(tooMany)).toContain('At most 10000');
  });

  // 【補足】メンバー一覧・メンバー詳細は「予約（Reserved）インターフェース」＝現状は招待制の API。
  // パスの形だけを確認している。
  it('lists members and member details on the reserved endpoints', async () => {
    const { call, calls } = harness();
    await call('qq_list_group_members', { cursor: 'C2' });
    await call('qq_get_group_member', { member_openid: 'M1' });
    expect(calls).toEqual([
      { method: 'GET', path: '/v2/groups/G123/members?cursor=C2' },
      { method: 'GET', path: '/v2/groups/G123/members/M1' },
    ]);
  });

  // 【補足】除名は batch_remove_members で複数名をまとめて処理し、ブラックリスト追加フラグも渡せる。
  it('kicks members with the blacklist flag', async () => {
    const { call, calls } = harness();
    await call('qq_kick_member', {
      member_openids: ['M1', 'M2'],
      add_to_member_blacklist: true,
    });
    expect(calls[0]).toEqual({
      method: 'POST',
      path: '/v2/groups/G123/batch_remove_members',
      body: { member_openids: ['M1', 'M2'], add_to_member_blacklist: true },
    });
  });

  // 【補足】member_openid と member_openids を両方指定した場合、片方を黙って捨てると意図しない人を
  // 除名（または除名漏れ）しかねないので、エラーにする。
  it('rejects a kick that names both target forms instead of dropping one', async () => {
    const { call, calls } = harness();
    const result = await call('qq_kick_member', {
      member_openid: 'M1',
      member_openids: ['M2'],
    });
    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('not both');
    expect(calls).toHaveLength(0);
  });

  // 【補足】ただし空配列 [] は「指定なし」とみなし、member_openid 側を使う（モデルが空配列を付けがちなため【推測】）。
  it('treats an empty member_openids array as absent', async () => {
    const { call, calls } = harness();
    await call('qq_kick_member', {
      member_openid: 'M1',
      member_openids: [],
    });
    expect(calls[0]?.body).toEqual({ member_openids: ['M1'] });
  });

  // 【補足】ブラックリスト更新は op 付きの POST。op に未定義の値（'remove'）を渡すとエラー。
  it('updates the blacklist with an op', async () => {
    const { call, calls } = harness();
    await call('qq_update_member_blacklist', {
      op: 'add',
      member_openids: ['M1'],
    });
    expect(calls[0]).toEqual({
      method: 'POST',
      path: '/v2/groups/G123/member_blacklist',
      body: { op: 'add', member_openids: ['M1'] },
    });
    const badOp = await call('qq_update_member_blacklist', {
      op: 'remove',
      member_openids: ['M1'],
    });
    expect(textOf(badOp)).toContain('must be one of');
  });

  // 【補足】グループ管理ツールでも、パスに埋め込む ID を URL エンコードしてパストラバーサルを防ぐ。
  it('encodes ids so a crafted value cannot escape its path segment', async () => {
    const { call, calls } = harness();
    await call('qq_get_group_member', { member_openid: 'a/../b' });
    expect(calls[0]?.path).toBe('/v2/groups/G123/members/a%2F..%2Fb');
  });

  // 【補足】グループ管理ツールも呼び出し結果をツール名付きでログに残すこと。
  it('logs each call outcome with the tool name', async () => {
    const { call, logs } = harness();
    await call('qq_get_group_info');
    expect(logs.join('\n')).toContain('qq_get_group_info ok');
  });
});

// 【補足】スキーマで宣言した制約（未知の引数禁止・必須項目など）を、handler 側の実行時検証でも守っているかの検証。
// LLM プロバイダーによってはスキーマを厳密に強制しないため、handler 側でも同じ検証が必要になる。
describe('argument validation the schemas promise', () => {
  // 【補足】全ツールに未知のキー __probe_unknown_key__ を渡し、黙って無視せずエラーにすることを確認する。
  it('rejects an unrecognized argument on every tool instead of dropping it', async () => {
    const h = harness();
    for (const tool of h.tools) {
      const result = await tool.handler(
        { __probe_unknown_key__: true },
        { sessionId: 'S1' },
      );
      expect(isError(result)).toBe(true);
      expect(textOf(result)).toContain('Unrecognized argument');
    }
    // qq_recall_message keeps its own wording for the accepted pair.
    // （訳）qq_recall_message は、受け付ける 2 引数（message_id と member_openid）を明示する独自の文言を使う。
    const recall = h.tools.find((tool) => tool.name === 'qq_recall_message');
    const recallResult = await recall!.handler(
      { openid: 'A'.repeat(32) },
      { sessionId: 'S1' },
    );
    expect(textOf(recallResult)).toContain(
      'qq_recall_message accepts only message_id and member_openid',
    );
    expect(h.calls).toHaveLength(0);
  });

  // 【補足】is_enable を is_enabled と綴り間違えた場合、その引数を無視して（意図と違う設定で）
  // ストラテジーを作ってしまわないよう、エラーにする。
  it('rejects a misspelled strategy argument instead of creating the strategy', async () => {
    const { call, calls } = harness();
    const result = await call('qq_create_join_approval_strategy', {
      group_ids: ['123456'],
      is_enabled: 'off',
    });
    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('is_enabled');
    expect(calls).toHaveLength(0);
  });

  // 【補足】招待制（予約）API を使うツールの説明文には 'Reserved interface' の注記が必須。
  // モデルが成功を前提にせず、プラットフォームの実際の応答（11253 など）をそのまま報告するよう促すため。
  it('marks every reserved endpoint in the model-facing description', () => {
    const descriptions = new Map(
      harness().tools.map((tool) => [tool.name, tool.description]),
    );
    for (const name of [
      'qq_get_group_info',
      'qq_get_bot_state',
      'qq_list_group_members',
      'qq_get_group_member',
      'qq_kick_member',
      'qq_list_member_blacklist',
      'qq_update_member_blacklist',
    ]) {
      expect(descriptions.get(name)).toContain('Reserved interface');
    }
  });

  // 【補足】mute_expire_at: ''（空文字）は「省略」とは意味が違い、op=del と組み合わせて「今すぐミュート解除」を表す。
  // 空文字を falsy として捨てずに、そのまま転送することを確認する（単一形式）。
  it('forwards an explicit empty mute expiry so op=del lifts the mute now', async () => {
    const { call, calls } = harness();
    await call('qq_set_mute', {
      member_openid: 'M1',
      op: 'del',
      mute_expire_at: '',
    });
    expect(calls[0]?.body).toEqual({
      members: [{ op: 'del', member_openid: 'M1', mute_expire_at: '' }],
    });
  });

  // 【補足】一括形式の各エントリでも、空文字の期限が保持されること。
  it('forwards an explicit empty mute expiry on a bulk entry too', async () => {
    const { call, calls } = harness();
    await call('qq_set_mute', {
      members: [{ op: 'del', member_openid: 'M1', mute_expire_at: '' }],
    });
    expect(calls[0]?.body).toEqual({
      members: [{ op: 'del', member_openid: 'M1', mute_expire_at: '' }],
    });
  });

  // 【補足】一括形式で op が欠けたエントリはエラー。どのエントリか（members[0].op）を示し、モデルが直しやすくする。
  it('rejects a bulk mute entry that omits op and names the entry', async () => {
    const { call, calls } = harness();
    const result = await call('qq_set_mute', {
      members: [{ member_openid: 'M1' }],
    });
    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('members[0].op');
    expect(calls).toHaveLength(0);
  });

  // 【補足】上の実行時検証に対応して、スキーマ側でも members の各要素で op が required と宣言されていること。
  it('declares op required on bulk mute items', () => {
    const setMute = harness().byName.get('qq_set_mute')!;
    const members = (
      setMute.inputSchema as {
        properties: { members: { items: Record<string, unknown> } };
      }
    ).properties.members.items;
    expect(members).toMatchObject({ required: ['member_openid', 'op'] });
  });

  // 【補足】members に配列でなくオブジェクトを渡した場合はエラー。2 つ目のケースでは member_openid も同時に
  // 渡しているが、壊れた members を無視して member_openid（別人 M2）にフォールバックすると誤操作になるので拒否する。
  it('rejects a non-array members value instead of falling back to member_openid', async () => {
    const { call, calls } = harness();
    const result = await call('qq_set_mute', {
      members: { member_openid: 'M1', op: 'add' },
    });
    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('must be an array');
    expect(calls).toHaveLength(0);

    const worse = harness();
    const result2 = await worse.call('qq_set_mute', {
      members: { member_openid: 'M1', op: 'add' },
      member_openid: 'M2',
    });
    expect(isError(result2)).toBe(true);
    expect(textOf(result2)).toContain('must be an array');
    expect(worse.calls).toHaveLength(0);
  });

  // 【補足】単一形式でも op（add=ミュート / del=解除）は必須。方向が不明なまま実行しない。
  it('requires op on the single-member mute form', async () => {
    const { call, calls } = harness();
    const result = await call('qq_set_mute', { member_openid: 'M1' });
    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('op is required');
    expect(calls).toHaveLength(0);
  });

  // 【補足】ミュートと解除で結果文とログが区別できること（'add M1' / 'del M1'）。
  // 同じ文言だと、モデルもユーザーも運用者も何が起きたか判別できない。
  it('reports the mute direction in the result text and the log', async () => {
    const added = harness();
    const addedText = await added.call('qq_set_mute', {
      member_openid: 'M1',
      op: 'add',
    });
    const deleted = harness();
    const deletedText = await deleted.call('qq_set_mute', {
      member_openid: 'M1',
      op: 'del',
    });
    expect(addedText).not.toBe(deletedText);
    expect(String(addedText)).toContain('add M1');
    expect(String(deletedText)).toContain('del M1');
    expect(added.logs.join('\n')).toContain('add M1');
    expect(deleted.logs.join('\n')).toContain('del M1');
  });

  // 【補足】更新時の group_action 内の group_ids も、作成時と同様に JSON の数値へ変換されること。
  it('converts group_action group ids to JSON numbers on update', async () => {
    const { call, calls } = harness();
    await call('qq_update_join_approval_strategy', {
      strategy_id: 'st_1',
      group_action: { op: 'add', group_ids: ['123456'] },
    });
    expect(calls[0]?.body).toEqual({
      group_action: { op: 'add', group_ids: [123456] },
    });
  });
});
