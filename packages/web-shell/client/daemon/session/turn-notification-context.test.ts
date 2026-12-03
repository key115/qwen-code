import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonEvent,
  DaemonPermissionTranscriptBlock,
  DaemonTextTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import {
  createTurnNotificationObserver,
  getTurnNotificationContent,
} from './turn-notification-context';

// 【補足】このファイルの役割: turn-notification-context.ts の単体テスト。
//   1. 前半 describe: createTurnNotificationObserver（ターン完了・承認待ちのブラウザ通知を「いつ・何回」出すか）
//      - scope（セッションを表す文字列）ごとの参照カウント retain、自分が送ったプロンプトの登録 admit、
//        daemon イベントの受け取り observe の組み合わせで、通知の重複排除・再生（replay）時の抑止を検証する。
//      - notify は vi.fn()（Mockito の mock に相当するスパイ関数）で、呼ばれた回数と引数を確認する。
//   2. 後半 describe: getTurnNotificationContent（トランスクリプトのブロック列から通知本文を作る）
//      - どの応答文・プロンプト文を選ぶか、秘密になり得る情報（コマンド・エラー文・添付パス）を漏らさないかを検証する。
// observe の第 4 引数 replay=true は「再接続時などに再生された過去イベント」を意味し、原則として通知しない。

// 【補足】ターン終了イベント（turn_complete）を作るヘルパー。stopReason で完了/キャンセル等を切り替える。
function terminal(promptId = 'p', stopReason = 'end_turn'): DaemonEvent {
  return {
    type: 'turn_complete',
    data: { sessionId: 's', promptId, stopReason },
  };
}

// 【補足】ツール実行の権限承認要求（permission_request）イベントを作るヘルパー。
function permission(requestId = 'p'): DaemonEvent {
  return {
    v: 1,
    type: 'permission_request',
    data: { sessionId: 's', requestId },
  };
}

describe('turn notification observer', () => {
  // 【補足】承認（approval）／質問（question）待ちの通知は requestId ごとに 1 回だけ出し、content（本文生成関数）も
  // 1 回しか呼ばないことを検証する。また承認待ち通知を出しても、そのターン自体は「通知済み」にならず、
  // 後の turn_complete で完了通知（admit 時のプロンプト文付き）が別途出る（計 3 回）ことも確かめる。
  // `as const` は配列要素をリテラル型（'approval' | 'question'）として扱わせる TypeScript の指定。
  it.each(['approval', 'question'] as const)(
    'notifies once per %s request without consuming its turn',
    (attention) => {
      const notify = vi.fn();
      const observer = createTurnNotificationObserver(notify);
      observer.retain('scope');
      observer.retain('scope');
      observer.admit('scope', 'p', 'Original prompt');
      const content = vi.fn(() => ({ attention, sessionTitle: 'Session' }));
      observer.observe('scope', 's', permission(), false, content);
      observer.observe('scope', 's', permission(), false, content);
      expect(content).toHaveBeenCalledOnce();
      expect(notify).toHaveBeenCalledExactlyOnceWith({
        key: JSON.stringify(['scope', 'permission', 'p']),
        sessionTitle: 'Session',
        outcome: attention,
      });
      observer.observe('scope', 's', permission('second'), false, content);
      observer.observe('scope', 's', terminal(), true);
      expect(notify).toHaveBeenCalledTimes(3);
      expect(notify).toHaveBeenLastCalledWith(
        expect.objectContaining({
          outcome: 'completed',
          promptText: 'Original prompt',
        }),
      );
    },
  );

  // 【補足】承認待ち通知を出さないケースを列挙して検証する:
  //   再生イベント / セッション ID 不一致（引数・データ・エンベロープ）/ 空白だけの requestId /
  //   retain されていない scope / content が undefined（UI 上に未解決の承認ブロックが無い）。
  // どれでも通知せず、しかも「処理済み」として消費しないので、後の正しいイベントでは 1 回通知される。
  it('ignores replay, invalid identities, and requests without an unresolved projection', () => {
    const notify = vi.fn();
    const observer = createTurnNotificationObserver(notify);
    observer.retain('scope');
    const content = vi.fn(() => ({ attention: 'approval' as const }));
    observer.observe('scope', 's', permission(), true, content);
    observer.observe('scope', 'other', permission(), false, content);
    observer.observe(
      'scope',
      's',
      { ...permission(), sessionId: 'other' } as DaemonEvent & {
        sessionId: string;
      },
      false,
      content,
    );
    observer.observe('scope', 's', permission(' '), false, content);
    observer.observe('unmounted', 's', permission(), false, content);
    observer.observe('scope', 's', permission(), false, () => undefined);
    expect(content).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    observer.observe('scope', 's', permission(), false, content);
    expect(notify).toHaveBeenCalledOnce();
  });

  // 【補足】notify が例外を投げても observe 自体は例外を外へ出さない（セッションのイベント処理を止めない）。
  // また重複排除のキーは scope ごとなので、同じ requestId でも別 scope（'other'）では改めて通知される。
  it('isolates failing action notifications and scopes the request cache', () => {
    const notify = vi.fn(() => {
      throw new Error('unavailable');
    });
    const observer = createTurnNotificationObserver(notify);
    observer.retain('scope');
    observer.retain('other');
    const content = { attention: 'question' as const };
    expect(() =>
      observer.observe('scope', 's', permission(), false, content),
    ).not.toThrow();
    observer.observe('scope', 's', permission(), false, content);
    observer.observe('other', 's', permission(), false, content);
    expect(notify).toHaveBeenCalledTimes(2);
  });
  // 【補足】stopReason → 通知の outcome の対応を検証する。end_turn は completed、cancelled は cancelled、
  // それ以外（max_tokens 等）は ended とし、「タスク全体が成功した」と誤解させる completed にはしない。
  it.each([
    ['end_turn', 'completed'],
    ['cancelled', 'cancelled'],
    ['max_tokens', 'ended'],
  ])('classifies %s without implying task-wide success', (reason, outcome) => {
    const notify = vi.fn();
    const observer = createTurnNotificationObserver(notify);
    observer.retain('scope');
    observer.observe('scope', 's', terminal('p', reason));
    expect(notify).toHaveBeenCalledWith({
      key: JSON.stringify(['scope', 'p']),
      outcome,
    });
  });

  // 【補足】キャンセル要求（prompt_cancelled）や通信エラー（stream_error）、再同期要求は「ターンの終了」ではないので通知しない。
  // 本当の終了である turn_error では failed を通知し、エラーメッセージ（'secret'）は通知に含めない。
  it('requires a real terminal and ignores cancellation requests and transport errors', () => {
    const notify = vi.fn();
    const observer = createTurnNotificationObserver(notify);
    observer.retain('scope');
    for (const type of [
      'prompt_cancelled',
      'stream_error',
      'state_resync_required',
    ]) {
      observer.observe('scope', 's', {
        type,
        data: { sessionId: 's', promptId: 'p' },
      });
    }
    expect(notify).not.toHaveBeenCalled();
    observer.observe('scope', 's', {
      type: 'turn_error',
      data: { sessionId: 's', promptId: 'p', message: 'secret' },
    });
    expect(notify).toHaveBeenCalledWith({
      key: JSON.stringify(['scope', 'p']),
      outcome: 'failed',
    });
  });

  // 【補足】本文生成（content 関数。トランスクリプト走査でコストがかかる）は、通知すると決まったときに 1 回だけ呼ぶ
  // （遅延評価）。無視される再生イベントや別セッションのイベント、2 回目の同じ終了イベントでは呼ばない。
  it('only computes content for an accepted terminal once', () => {
    const observer = createTurnNotificationObserver(vi.fn());
    observer.retain('scope');
    const content = vi.fn(() => ({ responseText: 'Done' }));
    observer.observe('scope', 's', terminal('history'), true, content);
    observer.observe('scope', 'other', terminal(), false, content);
    expect(content).not.toHaveBeenCalled();
    observer.observe('scope', 's', terminal(), false, content);
    observer.observe('scope', 's', terminal(), false, content);
    expect(content).toHaveBeenCalledOnce();
  });

  // 【補足】admit で登録したプロンプト文は、後から届くキュー開始イベント（pending_prompt_started）のテキスト
  // （'Daemon copy'）で上書きされない。またセッションタイトルが無いとき、プロンプト文から通知タイトルを作るが、
  // コードブロックの場合はフェンス行（```ts）ではなく中身の最初の行を使う。
  it('preserves admitted text over queued copies and derives a code title', () => {
    const notify = vi.fn();
    const observer = createTurnNotificationObserver(notify);
    observer.retain('scope');
    observer.admit('scope', 'p', '```ts\nexport const a = 1;\n```');
    observer.observe('scope', 's', {
      type: 'pending_prompt_started',
      data: { sessionId: 's', promptId: 'p', text: 'Daemon copy' },
    });
    observer.observe('scope', 's', terminal());
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionTitle: 'export const a = 1;',
        promptText: '```ts\nexport const a = 1;\n```',
      }),
    );
  });

  // 【補足】前半: キューに入ったプロンプト文は通知用に 4096 文字で切り詰める（巨大な文字列を通知に載せない）。
  // 後半: ターン途中に注入されたメッセージ（mid_turn_message_injected。ステアリング入力）は独立したターンに
  // ならないので pending から消す。別セッションの注入イベントは無視され、正しいセッションの注入で消える結果、
  // その ID の終了イベントは通知されない（通知は前半の 1 回のみ）。
  it('bounds pending prompt text and forgets mid-turn injections', () => {
    const notify = vi.fn();
    const observer = createTurnNotificationObserver(notify);
    observer.retain('scope');
    observer.observe('scope', 's', {
      type: 'pending_prompt_added',
      data: { sessionId: 's', promptId: 'p', text: 'x'.repeat(10000) },
    });
    observer.observe('scope', 's', terminal(), true);
    expect(notify.mock.calls[0][0].promptText).toHaveLength(4096);
    observer.admit('scope', 'injected', 'steering text');
    observer.observe('scope', 's', {
      type: 'mid_turn_message_injected',
      promptId: 'active',
      data: { sessionId: 'other', messageIds: ['injected'] },
    });
    observer.observe('scope', 's', {
      type: 'mid_turn_message_injected',
      promptId: 'active',
      data: { sessionId: 's', messageIds: ['injected'] },
    });
    observer.observe('scope', 's', terminal('injected'), true);
    expect(notify).toHaveBeenCalledOnce();
  });

  // 【補足】pending の上限（MAX_RECENT_TURNS=1024）を超えて admit すると最古の '0' が捨てられるので、
  // 再生された '0' の終了は通知されず、残っている '1024' は通知される（メモリ上限の検証）。
  it('evicts oldest pending labels at the scope limit', () => {
    const notify = vi.fn();
    const observer = createTurnNotificationObserver(notify);
    observer.retain('scope');
    for (let i = 0; i < 1025; i++)
      observer.admit('scope', String(i), 'Question');
    observer.observe('scope', 's', terminal('0'), true);
    expect(notify).not.toHaveBeenCalled();
    observer.observe('scope', 's', terminal('1024'), true);
    expect(notify).toHaveBeenCalledOnce();
  });

  // 【補足】接続直後に再生される過去履歴（自分が admit していないターン）は通知しない（大量通知の防止）。
  // 一方 admit 済みのターンは再生イベントでも 1 回だけ通知し（接続断中に終わったターンの取りこぼし防止）、
  // その後のライブ・再生の重複イベントでは通知しない。
  it('keeps initial history silent but catches up admitted prompts once', () => {
    const notify = vi.fn();
    const observer = createTurnNotificationObserver(notify);
    observer.retain('scope');
    observer.observe('scope', 's', terminal('history'), true);
    observer.admit('scope', 'p');
    observer.observe('scope', 's', terminal(), true);
    observer.observe('scope', 's', terminal());
    observer.observe('scope', 's', terminal(), true);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  // 【補足】同じセッションを複数ペインで開いて（retain 2 回）も通知は 1 回。終了イベントが admit より先に届いた場合も、
  // 既に通知済みなので後から admit＋再生しても重複しない。別ワークスペースの scope は独立に通知される。
  it('deduplicates multiple panes and a terminal that precedes admission', () => {
    const notify = vi.fn();
    const observer = createTurnNotificationObserver(notify);
    observer.retain('scope');
    observer.retain('scope');
    observer.observe('scope', 's', terminal());
    observer.admit('scope', 'p');
    observer.observe('scope', 's', terminal(), true);
    expect(notify).toHaveBeenCalledTimes(1);
    observer.retain('other-workspace');
    observer.observe('other-workspace', 's', terminal());
    expect(notify).toHaveBeenCalledTimes(2);
  });

  // 【補足】キュー開始イベントが再生（replay）で届いた場合は pending に登録しない（過去のキューは自分の待ち対象ではない）。
  // ライブで届いた場合だけ登録し、その後の再生された終了イベントでも通知できるようにする。
  it('tracks live queued prompts but never registers historical queue records', () => {
    const notify = vi.fn();
    const observer = createTurnNotificationObserver(notify);
    observer.retain('scope');
    const start = {
      type: 'pending_prompt_started',
      data: { sessionId: 's', promptId: 'p' },
    };
    observer.observe('scope', 's', start, true);
    observer.observe('scope', 's', terminal(), true);
    expect(notify).not.toHaveBeenCalled();
    observer.observe('scope', 's', start);
    observer.observe('scope', 's', terminal(), true);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  // 【補足】キューから取り消された（state=removed）プロンプトは消費済みとし、後で終了イベントが届いても通知しない。
  it('forgets removed prompts even if a later terminal is replayed', () => {
    const notify = vi.fn();
    const observer = createTurnNotificationObserver(notify);
    observer.retain('scope');
    observer.admit('scope', 'p');
    observer.observe('scope', 's', {
      type: 'pending_prompt_completed',
      data: { sessionId: 's', promptId: 'p', state: 'removed' },
    });
    observer.observe('scope', 's', terminal(), true);
    observer.observe('scope', 's', terminal());
    expect(notify).not.toHaveBeenCalled();
  });

  // 【補足】不正な終了イベント（別セッション / 空の promptId / エンベロープとデータで promptId が食い違う /
  // stopReason 欠落）は無視し、しかも「処理済み」にしないので、正しい終了イベントは後で通知される。
  it('rejects missing and conflicting identities without consuming the valid terminal', () => {
    const notify = vi.fn();
    const observer = createTurnNotificationObserver(notify);
    observer.retain('scope');
    observer.observe('scope', 'wrong-session', terminal());
    observer.observe('scope', 's', terminal(''));
    observer.observe('scope', 's', { ...terminal(), promptId: 'other' });
    observer.observe('scope', 's', {
      type: 'turn_complete',
      data: { sessionId: 's', promptId: 'p' },
    });
    expect(notify).not.toHaveBeenCalled();
    observer.observe('scope', 's', terminal());
    expect(notify).toHaveBeenCalledTimes(1);
  });

  // 【補足】retain の解放は queueMicrotask で遅延される。React の再マウント（解放→即再 retain）では pending の
  // 'p' が残って通知される。一方、最後のペインが解放されマイクロタスクが走った後（`await Promise.resolve()` で
  // マイクロタスクを消化させている）は scope の状態が破棄され、'later' は再生でも通知されない。
  it('preserves tracking on immediate remount but clears it after the last pane leaves', async () => {
    const notify = vi.fn();
    const observer = createTurnNotificationObserver(notify);
    const release = observer.retain('scope');
    observer.admit('scope', 'p');
    release();
    const nextRelease = observer.retain('scope');
    await Promise.resolve();
    observer.observe('scope', 's', terminal(), true);
    observer.admit('scope', 'later');
    nextRelease();
    await Promise.resolve();
    observer.retain('scope');
    observer.observe('scope', 's', terminal('later'), true);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  // 【補足】通知済みキャッシュ（handled）が上限を超えて古い '0' が忘れられても、再生された '0' は
  // pending に無いので通知されない（キャッシュ溢れで古い履歴が再通知される事故が起きない）。
  it('does not replay old history after the recent cache reaches its bound', () => {
    const notify = vi.fn();
    const observer = createTurnNotificationObserver(notify);
    observer.retain('scope');
    for (let index = 0; index < 1100; index++)
      observer.observe('scope', 's', terminal(String(index)));
    observer.observe('scope', 's', terminal('0'), true);
    expect(notify).toHaveBeenCalledTimes(1100);
  });

  // 【補足】ターン完了通知でも、notify の例外（通知 API が使えない等）が daemon のイベント処理へ漏れないことを検証する。
  it('isolates a failing notification callback from the daemon stream', () => {
    const observer = createTurnNotificationObserver(() => {
      throw new Error('display unavailable');
    });
    observer.retain('scope');
    expect(() => observer.observe('scope', 's', terminal())).not.toThrow();
  });
});

describe('turn notification content', () => {
  // 【補足】承認要求のトランスクリプトブロックを作るヘルパー。toolCall の形で承認か質問かが決まり、
  // resolved に値（'allowed' 等）があれば既に応答済みを表す。
  const approvalBlock = (
    toolCall: unknown,
    resolved?: string,
  ): DaemonPermissionTranscriptBlock => ({
    id: 'permission-p',
    kind: 'permission',
    requestId: 'p',
    sessionId: 's',
    title: 'Sensitive command or question',
    options: [],
    preview: { kind: 'generic' },
    toolCall,
    resolved,
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  });

  // 【補足】承認要求を UI と同じ判定で分類する: AskUserQuestion ツール、またはツール名の無い旧形式で input.questions を
  // 持つものは question、それ以外（Bash や、questions を持っていても別名のツール）は approval。
  // 通知内容にはコマンドや質問文などの詳細を含めない（ロック画面等に機密情報を出さないため）ことも検証する。
  it.each([
    [{ name: 'Bash', input: { command: 'private command' } }, 'approval'],
    [
      {
        _meta: { toolName: 'AskUserQuestion' },
        rawInput: { questions: [{ question: 'Private question?' }] },
      },
      'question',
    ],
    [{ input: { questions: [{ question: 'Legacy question?' }] } }, 'question'],
    [
      { _meta: { toolName: 'other_tool' }, args: { questions: [] } },
      'approval',
    ],
  ] as const)(
    'classifies the same pending request as the UI without copying its details (%s)',
    (toolCall, attention) => {
      const content = getTurnNotificationContent(
        permission(),
        [approvalBlock(toolCall)],
        'Session title',
      );
      expect(content).toEqual({ sessionTitle: 'Session title', attention });
    },
  );

  // 【補足】requestId が一致し、かつ未応答の承認ブロックが無ければ undefined（＝通知しない）を返すことを検証する。
  it('requires the matching unresolved permission block', () => {
    expect(
      getTurnNotificationContent(
        permission('other'),
        [approvalBlock({})],
        'Session',
      ),
    ).toBeUndefined();
    expect(
      getTurnNotificationContent(
        permission(),
        [approvalBlock({}, 'allowed')],
        'Session',
      ),
    ).toBeUndefined();
    expect(
      getTurnNotificationContent(permission(), [], 'Session'),
    ).toBeUndefined();
  });

  // 【補足】promptId='p' の assistant テキストブロックを作るヘルパー。extra で kind や meta などを上書きする。
  // Partial<T> は T の全プロパティを省略可能にした型。
  const block = (
    text: string,
    extra: Partial<DaemonTextTranscriptBlock> = {},
  ): DaemonTextTranscriptBlock => ({
    id: text,
    kind: 'assistant',
    text,
    promptId: 'p',
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  });

  // 【補足】応答文には「そのターンの、メイン（子ツール由来でない）assistant ブロックの最後のもの」を選ぶ。
  // 思考（thought）、サブエージェントの子出力、バックグラウンド通知、ビジョン通知、別ターン、promptId 不明のブロックは除外。
  // 作った content をそのまま observe に渡すと通知に反映されることも確認する。
  it('selects the last main assistant response for the exact turn', () => {
    const content = getTurnNotificationContent(
      terminal(),
      [
        block('commentary'),
        block('final response'),
        block('thought', { kind: 'thought' }),
        block('child', { parentToolCallId: 'tool' }),
        block('background', { meta: { source: 'background_notification' } }),
        block('vision', { meta: { source: 'vision_bridge_notice' } }),
        block('another turn', { promptId: 'other' }),
        block('unidentified', { promptId: undefined }),
      ],
      'Session title',
    );
    expect(content).toEqual({
      sessionTitle: 'Session title',
      responseText: 'final response',
    });
    const notify = vi.fn();
    const observer = createTurnNotificationObserver(notify);
    observer.retain('scope');
    observer.observe('scope', 's', terminal(), false, content);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining(content!));
  });

  it('skips a compression row when selecting the turn response', () => {
    // The row renders as `role: 'system'` but its `meta.source` is
    // `slash_command`, so only the adapter's own decision excludes it (#12141).
    // コンテキスト圧縮の行は `role: 'system'` として描画されるが、`meta.source` は `slash_command` なので、
    // アダプター自身の判定（assistantBlockRendersAsSystemNotice）でしか除外できない（#12141）。
    const content = getTurnNotificationContent(
      terminal(),
      [
        block('final response'),
        block('Context compressed (~2123 -> ~58).', {
          meta: {
            source: 'slash_command',
            contextCompression: {
              phase: 'done',
              originalTokenCount: 2123,
              newTokenCount: 58,
            },
          },
        }),
      ],
      'Session title',
    );
    expect(content).toEqual({
      sessionTitle: 'Session title',
      responseText: 'final response',
    });
  });

  // 【補足】タイトル未設定の新規セッションでは、このターンのユーザー入力の 1 行目（前後空白除去）をタイトルにする。
  // 別ターン・子ツール・promptId 不明のユーザーブロックは使わない。明示タイトルがあればそれを優先する。
  it('uses this turn request when a new session has no title yet', () => {
    const blocks = [
      block('old request', { kind: 'user', promptId: 'old' }),
      block('child request', { kind: 'user', parentToolCallId: 'tool' }),
      block('unidentified request', { kind: 'user', promptId: undefined }),
      block('  Fix notifications\nMore context', { kind: 'user' }),
      block('Done'),
    ];
    expect(getTurnNotificationContent(terminal(), blocks, undefined)).toEqual({
      sessionTitle: 'Fix notifications',
      promptText: '  Fix notifications\nMore context',
      responseText: 'Done',
    });
    expect(
      getTurnNotificationContent(terminal(), blocks, 'Explicit title'),
    ).toEqual({
      sessionTitle: 'Explicit title',
      promptText: '  Fix notifications\nMore context',
      responseText: 'Done',
    });
  });

  // 【補足】ローカルで送ったユーザーブロックに promptId がまだ付いていない（content にプロンプト文が無い）場合、
  // admit 時に登録したラベルをプロンプト文・タイトルの代わりに使う。明示タイトルがあればタイトルだけそちらを使う。
  it('uses admitted labels when the local user block has no prompt id', () => {
    const notify = vi.fn();
    const observer = createTurnNotificationObserver(notify);
    observer.retain('scope');
    observer.admit('scope', 'old', 'Old request');
    observer.admit('scope', 'p', '  Current request\nDetails');
    const content = getTurnNotificationContent(
      terminal(),
      [
        block('Current request', { kind: 'user', promptId: undefined }),
        block('Done'),
      ],
      undefined,
    );
    observer.observe('scope', 's', terminal(), false, content);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionTitle: 'Current request',
        promptText: 'Current request\nDetails',
        responseText: 'Done',
      }),
    );
    observer.admit('scope', 'named', 'Request fallback');
    observer.observe('scope', 's', terminal('named'), false, {
      sessionTitle: 'Explicit title',
    });
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionTitle: 'Explicit title',
        promptText: 'Request fallback',
      }),
    );
  });

  // 【補足】キューに入った複数行プロンプトは、再生された終了イベントでもプロンプト文として通知に使える。
  // remove したプロンプトは通知されない。scope を解放（release → マイクロタスク消化）すると pending のラベルも
  // 破棄されるため、再 retain 後の 'later' の通知にはプロンプト文が含まれない。
  it('keeps multiline queued prompts across replay and clears them on release', async () => {
    const notify = vi.fn();
    const observer = createTurnNotificationObserver(notify);
    const release = observer.retain('scope');
    observer.observe('scope', 's', {
      type: 'pending_prompt_started',
      data: { sessionId: 's', promptId: 'p', text: 'Question\nDetails' },
    });
    observer.observe('scope', 's', terminal(), true, {
      sessionTitle: 'Existing title',
    });
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionTitle: 'Existing title',
        promptText: 'Question\nDetails',
      }),
    );
    observer.admit('scope', 'removed', 'Removed question');
    observer.remove('scope', 'removed');
    observer.observe('scope', 's', terminal('removed'), true);
    expect(notify).toHaveBeenCalledOnce();
    observer.admit('scope', 'later', 'Abandoned question');
    release();
    await Promise.resolve();
    observer.retain('scope');
    observer.observe('scope', 's', terminal('later'), false, {
      sessionTitle: 'Title is not the question',
    });
    expect(notify).toHaveBeenLastCalledWith({
      key: JSON.stringify(['scope', 'later']),
      outcome: 'completed',
      sessionTitle: 'Title is not the question',
    });
  });

  // 【補足】失敗（turn_error）時は、このターンのプロンプト文は含めるが、途中までの応答文やエラー詳細は含めない。
  it('includes the exact user prompt on failure without a partial reply', () => {
    expect(
      getTurnNotificationContent(
        {
          type: 'turn_error',
          data: { sessionId: 's', promptId: 'p', error: 'private error' },
        },
        [
          block('Previous question', { kind: 'user', promptId: 'old' }),
          block('Current question', { kind: 'user' }),
          block('partial response'),
        ],
        'Title',
      ),
    ).toEqual({ sessionTitle: 'Title', promptText: 'Current question' });
  });

  // 【補足】プロンプト末尾に付く添付参照行（@attachment:///...。ファイルパスが漏れ得る）は通知から除く。
  // ただし文中に同じ文字列が出てくるだけなら本文の一部なので変更しない。
  it('omits transport attachment tails without changing prompt prose', () => {
    expect(
      getTurnNotificationContent(
        terminal(),
        [
          block('check\n\n@attachment:///private.txt', { kind: 'user' }),
          block('Done'),
        ],
        undefined,
      ),
    ).toEqual({
      sessionTitle: 'check',
      promptText: 'check',
      responseText: 'Done',
    });
    expect(
      getTurnNotificationContent(
        terminal(),
        [block('Discuss @attachment:/// tokens', { kind: 'user' })],
        'Title',
      )?.promptText,
    ).toBe('Discuss @attachment:/// tokens');
  });

  // 【補足】応答に埋め込まれた insight セグメント（{"insight_ready":...} 等の内部 JSON）は通知から除き、表示される文だけ残す。
  // 普通の文章中に "insight_ready" という語が出るだけならそのまま。末尾に壊れた（閉じていない）insight JSON が
  // あるなど安全に切り分けられない場合は、応答文自体を通知に含めない（内部パスの漏洩防止）。
  it('keeps visible insight prose while omitting internal segments', () => {
    for (const text of [
      'Report ready\n{"insight_ready":{"path":"/tmp/r.md"}}',
      'the marker "insight_ready": is emitted',
    ]) {
      expect(
        getTurnNotificationContent(terminal(), [block(text)], 'Title')
          ?.responseText,
      ).toBe(text.startsWith('Report') ? 'Report ready' : text);
    }
    expect(
      getTurnNotificationContent(
        terminal(),
        [
          block(
            'Report ready\n{"insight_ready":{"path":"/tmp/r.md"}}\n{"insight_error":{"path":"/private',
          ),
        ],
        'Title',
      ),
    ).toEqual({ sessionTitle: 'Title' });
    expect(
      getTurnNotificationContent(
        terminal(),
        [block('{"insight_ready":{"path":"/private')],
        'Title',
      ),
    ).toEqual({ sessionTitle: 'Title' });
  });

  // 【補足】まとめて「漏らさない・取り違えない」ことを検証する:
  //   別ターン（promptId 不一致）の質問・回答を借用しない / 失敗時の途中応答を出さない /
  //   最後の応答が insight の JSON だけなら（前の commentary に戻らず）応答文なし / promptId が空なら応答文なし。
  it('does not borrow old replies or expose partial failure replies and insight payloads', () => {
    expect(
      getTurnNotificationContent(
        terminal('new'),
        [block('old question', { kind: 'user' }), block('old answer')],
        undefined,
      ),
    ).toEqual({ sessionTitle: undefined });
    expect(
      getTurnNotificationContent(
        {
          type: 'turn_error',
          data: { sessionId: 's', promptId: 'p', error: 'private error' },
        },
        [block('partial response')],
        'Title',
      ),
    ).toEqual({ sessionTitle: 'Title' });
    expect(
      getTurnNotificationContent(
        terminal(),
        [
          block('commentary'),
          block('{"insight_ready":{"path":"/private/report.html"}}'),
        ],
        'Title',
      ),
    ).toEqual({ sessionTitle: 'Title' });
    expect(
      getTurnNotificationContent(
        terminal(''),
        [block('unidentified', { promptId: undefined })],
        'Title',
      ),
    ).toEqual({ sessionTitle: 'Title' });
  });
});
