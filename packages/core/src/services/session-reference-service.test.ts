/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-reference-service.ts の SessionReferenceService の単体テスト。
// このサービスは、ユーザーが `@` で過去のチャットセッションを参照したとき（packages/cli/src/ui/hooks/atCommandProcessor.ts）に
// そのセッションを読み込み、LLM を使わずに機械的に「軽量化（slim）」したテキストへ変換して現在の会話に注入する。
// 検証の観点:
// 1. どの発言を残し、どれを落とすか（思考 thought・ツール結果本文・hook 用の文脈は落とす）
// 2. ツール呼び出しを `[tool: 名前 — 状態]` の 1 行要約にすること
// 3. トークン予算（budgetTokens）を超えたら古いターンから削り `[earlier turns omitted]` を付けること
// 4. approxTokens（概算トークン数）にヘッダー等のオーバーヘッドが正しく含まれること
// 5. タイトルの決め方（明示指定 > custom_title レコード > 最初のユーザー発言 > セッション ID）
import { describe, it, expect, vi } from 'vitest';
import type { Content, Part } from '@google/genai';
import { SessionReferenceService } from './session-reference-service.js';
import type { ResumedSessionData } from './sessionService.js';
import {
  content,
  fnCall,
  fnResponse,
  modelText,
  userText,
} from '../test-utils/model-fixtures.js';

// 【補足】ディスク上のトランスクリプトを読む代わりに、メモリ上のメッセージ配列から
// ResumedSessionData（sessionService.ts の loadSession() が返す形）を組み立てるヘルパー。
// `as never` / `as ResumedSessionData` はテスト用に型チェックを緩めるためのキャスト。
function fakeResumed(messages: unknown[]): ResumedSessionData {
  return {
    conversation: {
      sessionId: 's1',
      projectHash: 'h',
      startTime: '',
      lastUpdated: '',
      messages: messages as never,
    },
    filePath: '/tmp/s1.jsonl',
    lastCompletedUuid: null,
  } as ResumedSessionData;
}

// 【補足】SessionReferenceService を作り、内部の loadSession メソッドをモックに差し替える。
// private メソッドなので `as unknown as {...}` で型を一度捨ててから上書きしている（TS の private は
// コンパイル時だけの制約で、実行時には普通のプロパティとして書き換えられる。Java のリフレクションに近い用途）。
// resumed に undefined を渡すと「セッションが見つからない」状態を再現できる。
function makeSvc(resumed: ResumedSessionData | undefined) {
  const svc = new SessionReferenceService('/proj');
  (svc as unknown as { loadSession: () => Promise<unknown> }).loadSession = vi
    .fn()
    .mockResolvedValue(resumed);
  return svc;
}

/** Resolves session `s1` holding `messages`; fails if it is not found. （`messages` を持つセッション `s1` を解決する。見つからなければテストを失敗させる。） */
async function resolveS1(
  messages: unknown[],
  opts?: { budgetTokens?: number; title?: string },
) {
  const svc = makeSvc(fakeResumed(messages));
  const res = await svc.resolve('s1', opts);
  if ('notFound' in res) throw new Error('unexpected');
  return { res, svc };
}

// 【補足】トランスクリプトのレコード（ChatRecord）を簡潔に作るファクトリ群。
// user/assistant は会話の発言、toolResult はツール実行結果（toolCallResult に状態やエラーを持つ）。
const user = (text: string) => ({ type: 'user', message: userText(text) });

const assistant = (message: Content) => ({ type: 'assistant', message });

const toolResult = (
  toolCallResult: Record<string, unknown>,
  ...parts: Part[]
) => ({
  type: 'tool_result',
  toolCallResult,
  message: content('user', ...parts),
});

/** A custom_title system record; `systemPayload` only when a title is given. （custom_title の system レコードを作る。`systemPayload` はタイトル指定時のみ付ける。） */
const customTitle = (title?: string) => ({
  type: 'system',
  subtype: 'custom_title',
  ...(title !== undefined ? { systemPayload: { customTitle: title } } : {}),
  message: undefined,
});

/** 50 user turns of ~400 chars each: `turn 0 xxx…` to `turn 49 xxx…`. （約 400 文字のユーザーターンを 50 個: `turn 0 xxx…` 〜 `turn 49 xxx…`。） */
const manyTurns = () =>
  Array.from({ length: 50 }, (_, i) => user(`turn ${i} ` + 'x'.repeat(400)));

describe('SessionReferenceService', () => {
  // 【補足】セッションが存在しなければ例外ではなく { notFound: true } を返す（呼び出し側がエラー表示を選べるように）。
  it('returns notFound when session is missing', async () => {
    const svc = makeSvc(undefined);
    expect(await svc.resolve('missing')).toEqual({ notFound: true });
  });

  // 【補足】思考（thought: true）パートはモデル内部の推論なので参照テキストに含めない。通常のテキストは
  // `User:` / `Assistant:` のラベル付きで残る。
  it('keeps user + assistant text and drops thoughts', async () => {
    const { res } = await resolveS1([
      user('hi'),
      assistant(
        content('model', { thought: true, text: 'reason' }, { text: 'hello' }),
      ),
    ]);
    expect(res.text).toContain('User: hi');
    expect(res.text).toContain('Assistant: hello');
    expect(res.text).not.toContain('reason');
  });

  // 【補足】ユーザーレコードに表示用メタデータ（systemPayload.displayText）があれば、モデルに送った展開後のプロンプト
  // （@file の展開結果や hook が差し込んだ `<qwen:user-prompt-submit-context>` 文脈）ではなく、ユーザーが実際に入力した
  // 元の文字列をタイトルと本文に使うことを確認する。hook 用の文脈が別セッションへ漏れないようにするため。
  it('uses clean user display metadata for referenced text and title', async () => {
    const { res } = await resolveS1([
      {
        type: 'user',
        message: content(
          'user',
          { text: 'expanded model prompt' },
          {
            text: [
              '<qwen:user-prompt-submit-context>',
              'hook-only context',
              '</qwen:user-prompt-submit-context>',
            ].join('\n'),
          },
        ),
        systemPayload: {
          displayText: 'raw @file prompt',
          hookContext: 'hook-only context',
        },
      },
    ]);

    expect(res.meta.title).toBe('raw @file prompt');
    expect(res.text).toContain('User: raw @file prompt');
    expect(res.text).not.toContain('hook-only context');
  });

  // 【補足】subtype が 'notification'（バックグラウンドエージェント完了通知など）のレコードは例外で、
  // UI 用の短い表示ラベルではなくモデルに渡された本文の方を残す（参照先でモデルが内容を理解できるように）。
  it('keeps notification model text instead of its display label', async () => {
    const { res } = await resolveS1([
      {
        type: 'user',
        subtype: 'notification',
        message: userText('notification model text'),
        systemPayload: { displayText: 'Background agent completed' },
      },
    ]);

    expect(res.text).toContain('User: notification model text');
    expect(res.text).not.toContain('Background agent completed');
  });

  // 【補足】ツール結果は本文（大きくなりがち）を捨て、`[tool: read_file — ok]` という 1 行要約にする。
  // トークン予算を節約するため。
  it('collapses tool calls to one-line summaries without result bodies', async () => {
    const { res } = await resolveS1([
      toolResult({ callId: 'c1' }, fnResponse('read_file', { huge: 'BODY' })),
    ]);
    expect(res.text).toContain('[tool: read_file — ok]');
    expect(res.text).not.toContain('BODY');
  });

  // 【補足】toolCallResult.error があれば状態は 'error' と表示される。
  it('marks a failed tool call as error', async () => {
    const { res } = await resolveS1([
      toolResult(
        { callId: 'c1', error: new Error('boom') },
        fnResponse('write_file', {}),
      ),
    ]);
    expect(res.text).toContain('[tool: write_file — error]');
  });

  // 【補足】status: 'cancelled' はそのまま 'cancelled' と表示され、誤って 'ok' にならないことを確認する。
  it('marks a cancelled tool call as cancelled, not ok', async () => {
    const { res } = await resolveS1([
      toolResult(
        { callId: 'c1', status: 'cancelled' },
        fnResponse('read_file', {}),
      ),
    ]);
    expect(res.text).toContain('[tool: read_file — cancelled]');
    expect(res.text).not.toContain('[tool: read_file — ok]');
  });

  // 【補足】内部の status 値 'success' は表示上 'ok' に変換され、'success' という文字列は出力に現れない。
  it('maps a successful tool call status to the ok display label', async () => {
    const { res } = await resolveS1([
      toolResult(
        { callId: 'c1', status: 'success' },
        fnResponse('read_file', {}),
      ),
    ]);
    expect(res.text).toContain('[tool: read_file — ok]');
    expect(res.text).not.toContain('success');
  });

  // 【補足】functionResponse パートを持たないエラー結果でも例外にならず、セッションの解決が成功することを確認する。
  it('surfaces an error tool_result that has no functionResponse parts', async () => {
    const { res } = await resolveS1([
      toolResult({ callId: 'c1', error: new Error('permission denied') }),
    ]);
    // No functionResponse names to derive a tool line from; the record
    // contributes nothing to the slimmed output. Verify it does not throw
    // and the session still resolves.
    //
    // 日本語
    // ツール行を作るための functionResponse 名が無いので、このレコードは軽量化後の出力に何も寄与しない。
    // 例外を投げず、セッションが問題なく解決されることを確認する。
    expect(res.text).toContain('Referenced session');
  });

  // 【補足】過去の不具合の回帰テスト（【推測】）: ツール呼び出しを含むアシスタントターンでテキストまで落としていないか。
  it('keeps assistant text on a turn that ALSO calls a tool', async () => {
    // An assistant turn that calls a tool is a SINGLE record carrying both the
    // text and the functionCall parts; the paired tool_result carries the
    // response. The assistant preamble must not be dropped.
    //
    // 日本語
    // ツールを呼び出すアシスタントターンは、テキストと functionCall パートの両方を持つ「1 つの」レコードであり、
    // 対になる tool_result が応答を持つ。アシスタントの前置き（説明文）を落としてはならない。
    const { res } = await resolveS1([
      assistant(
        content(
          'model',
          { text: "I'll read the config to check X" },
          fnCall('read_file', {}),
        ),
      ),
      toolResult({ callId: 'c1' }, fnResponse('read_file', { huge: 'BODY' })),
    ]);
    expect(res.text).toContain("Assistant: I'll read the config to check X");
    // exactly one tool line (from the response side), not duplicated
    // 日本語: ツール行はちょうど 1 行（応答側から生成）で、重複しないこと
    // 【補足】呼び出し側（functionCall）からも行を作ると、常に "ok" の重複行が出てしまうため応答側だけから作る。
    expect(res.text.match(/\[tool: read_file — ok\]/g)).toHaveLength(1);
    expect(res.text).not.toContain('BODY');
  });

  // 【補足】1 つの tool_result に複数の functionResponse がある（並列ツール呼び出し）場合は、それぞれ 1 行ずつ出す。
  it('emits one tool line per parallel tool call in a single turn', async () => {
    const { res } = await resolveS1([
      toolResult(
        { callId: 'c1' },
        fnResponse('read_file', {}),
        fnResponse('grep', {}),
      ),
    ]);
    expect(res.text).toContain('[tool: read_file — ok]');
    expect(res.text).toContain('[tool: grep — ok]');
  });

  // 【補足】最新ターン 1 つだけで予算を超えても、本文が省略マーカーだけになってはいけない。
  // 最新ターンは必ず残し、それより古いターンを削ることを確認する（直近の文脈が最も重要なため）。
  it('retains the newest turn even when it alone exceeds the budget', async () => {
    const { res } = await resolveS1(
      [
        user('old turn'),
        assistant(modelText('huge newest turn ' + 'y'.repeat(4000))),
      ],
      { budgetTokens: 50, title: 's1' },
    );
    expect(res.truncated).toBe(true);
    expect(res.text).toContain('[earlier turns omitted]');
    // the newest turn is still present, not collapsed to just the marker
    // 日本語: 最新ターンはマーカーだけに潰されず、まだ残っていること
    expect(res.text).toContain('huge newest turn');
    expect(res.text).not.toContain('old turn');
  });

  // 【補足】50 ターン（各約 400 文字）を予算 200 トークンで解決し、新しい方から残して古い方を削る
  //（tail-trim）ことと、truncated フラグが立つことを確認する。
  it('tail-trims to budget and marks truncated', async () => {
    const { res } = await resolveS1(manyTurns(), {
      budgetTokens: 200,
      title: 's1',
    });
    expect(res.truncated).toBe(true);
    expect(res.text).toContain('[earlier turns omitted]');
    expect(res.text).toContain('turn 49'); // newest retained （最新ターンは残る）
    expect(res.text).not.toContain('turn 0 '); // oldest dropped （最古のターンは削られる）
  });

  // 【補足】テキストを持つレコードが 1 つもない場合（custom_title だけ等）は `(no textual content)` を出す。
  it('emits a placeholder when there is no textual content', async () => {
    const { res } = await resolveS1([customTitle()]);
    expect(res.text).toContain('(no textual content)');
    expect(res.truncated).toBe(false);
  });

  // 【補足】approxTokens はヘッダー行も含めた、実際に注入されるテキスト全体の概算でなければならない。
  // `svc['estimate']` はブラケット記法で private メソッドにアクセスしている（TS はこの書き方なら private を許す）。
  it('includes header overhead in approxTokens', async () => {
    const { res, svc } = await resolveS1([user('hello')], { title: 'Test' });
    // approxTokens must account for the header overhead, not just the body.
    // 日本語: approxTokens は本文だけでなくヘッダーのオーバーヘッドも計上しなければならない。
    const bodyOnly = svc['estimate'](['User: hello']);
    expect(res.meta.approxTokens).toBeGreaterThan(bodyOnly);
  });

  // 【補足】切り詰めていない場合は省略マーカーが出力に無いので、そのコストも approxTokens に含めない
  //（本文 + ヘッダーの概算とぴったり一致する）。
  it('excludes omission marker cost from approxTokens when not truncated', async () => {
    const { res, svc } = await resolveS1([user('hello')], { title: 'Test' });
    expect(res.truncated).toBe(false);
    const header = '--- Referenced session "Test" (slimmed, read-only) ---';
    const expected =
      svc['estimate'](['User: hello']) + svc['estimate']([header]);
    expect(res.meta.approxTokens).toBe(expected);
  });

  // 【補足】切り詰めた場合は、残した行 + ヘッダー + 省略マーカーの合計と一致することを確認する。
  // 出力テキストからヘッダーとマーカーを取り除いた残りを「残した行」として再計算している。
  it('includes omission marker cost in approxTokens when truncated', async () => {
    const { res, svc } = await resolveS1(manyTurns(), {
      budgetTokens: 200,
      title: 's1',
    });
    expect(res.truncated).toBe(true);
    const header = '--- Referenced session "s1" (slimmed, read-only) ---';
    const overhead = svc['estimate']([header, '[earlier turns omitted]']);
    const kept = res.text
      .replace(header + '\n', '')
      .replace('[earlier turns omitted]\n', '')
      .split('\n');
    expect(res.meta.approxTokens).toBe(svc['estimate'](kept) + overhead);
  });
});

// 【補足】参照ブロックのヘッダーに使うタイトルの決定ルールを検証する。
// 優先順位: 明示的な title オプション > 最後の custom_title レコード > 最初のユーザー発言の 1 行目（80 文字で切り詰め）
// > セッション ID。
describe('title derivation', () => {
  it('derives title from first user message when no explicit title given', async () => {
    const { res } = await resolveS1([
      user('Fix the auth bug'),
      assistant(modelText('Sure')),
    ]);
    expect(res.meta.title).toBe('Fix the auth bug');
    expect(res.text).toContain('Referenced session "Fix the auth bug"');
  });

  it('prefers a custom_title system record over the first user message', async () => {
    const { res } = await resolveS1([
      customTitle('Auth bug investigation'),
      user('Fix the auth bug'),
    ]);
    expect(res.meta.title).toBe('Auth bug investigation');
  });

  // 【補足】途中で名前を変更したセッションには custom_title レコードが複数あるので、最後のものを使う。
  it('uses the last custom_title when a session has been renamed', async () => {
    const { res } = await resolveS1([
      customTitle('Fix the auth bug'),
      user('hello'),
      customTitle('Auth investigation'),
    ]);
    expect(res.meta.title).toBe('Auth investigation');
  });

  // 【補足】長い場合は末尾の `...` を含めて合計 80 文字に切り詰める。
  it('truncates a long first user message to 80 chars', async () => {
    const { res } = await resolveS1([user('A'.repeat(120))]);
    expect(res.meta.title).toHaveLength(80);
    expect(res.meta.title.endsWith('...')).toBe(true);
  });

  it('uses only the first line of a multi-line user message', async () => {
    const { res } = await resolveS1([user('Short title\nLonger body text')]);
    expect(res.meta.title).toBe('Short title');
  });

  it('falls back to sessionId when there are no user messages', async () => {
    const { res } = await resolveS1([customTitle()]);
    expect(res.meta.title).toBe('s1');
  });

  it('prefers an explicit title over derivation', async () => {
    const { res } = await resolveS1([user('First message')], {
      title: 'Custom Title',
    });
    expect(res.meta.title).toBe('Custom Title');
  });
});
