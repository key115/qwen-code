/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: event-adapter.ts の検証。core の会話ループ（GeminiClient の sendMessageStream）が
// 送り出すストリームイベント（ServerGeminiStreamEvent: content / thought / tool_call_request / finished / error / retry など）を、
// OpenTUI 版 UI が扱う「UI 非依存（neutral）なイベント」（OpenTuiStreamEvent: text / thinking / tool-start / segment-end ...）
// に変換するアダプターをテストする。主な対象:
//   - createEventMapper(): イベント 1 件を受け取り、UI イベントの配列を返す変換関数を作る（状態を持つ。例: 思考ブロックの開閉）
//   - renderResultDisplay(): ツール結果の表示用データ（resultDisplay）を文字列にする
//   - toolResultEvent(): ツール結果を構造化ペイロード（diff / todos / ansi / subagentSummary など）付きの UI イベントにする
// 変換結果は live-session.ts / live-session-model.ts で画面の履歴に積まれる。
// 多くのテストは Ink 版（useGeminiStream.ts など）と同じ文言・挙動になっていること（ink parity）を確認している。
import { describe, it, expect } from 'vitest';
import { emptyGoalSnapshot } from '@qwen-code/qwen-code-core/goals/goal-protocol.js';
import {
  foldLiveEvent,
  snapshotCanonicalHistory,
} from './live-session-model.js';
import {
  createEventMapper,
  renderResultDisplay,
  toolResultEvent,
} from './event-adapter.js';

// 【補足】createEventMapper が返す関数の第 1 引数の型（＝入力イベント型）を取り出す。
// Parameters<F>[0] は関数型 F の第 1 引数の型、ReturnType<F> は戻り値の型を得る TypeScript の組み込み型。
// テストでは簡略化したオブジェクトを `as unknown as AnyEv` で無理やりこの型に見せている（Java のキャストに近いが実行時チェックはない）。
type AnyEv = Parameters<ReturnType<typeof createEventMapper>>[0];

describe('event-adapter (ServerGeminiStreamEvent -> neutral)', () => {
  // 【補足】クォータ（利用枠）超過の結果は i18n で現在の言語（ここでは繁体字中国語）の文言に変換されるが、
  // 普通のテキストはそのまま返すこと。言語設定はグローバルなので finally で英語に戻す。
  it('formats marked quota results without touching ordinary text', async () => {
    const { initializeI18n, setLanguageAsync } = await import(
      '../../i18n/index.js'
    );
    await initializeI18n('zh-TW');
    try {
      expect(
        renderResultDisplay({ type: 'subscription_quota', memberType: 'pro' }),
      ).toBe('週額度已用完，請在額度恢復後重試。');
      const text =
        "You've used up your weekly credits. Please try again after the reset.";
      expect(renderResultDisplay(text)).toBe(text);
    } finally {
      await setLanguageAsync('en');
    }
  });
  // 【補足】Advisor（レビュー役モデル）の助言はそのまま表示テキストに、過去の構造化レビューは Markdown の見出し付きに整形される。
  it('formats native Advisor advice and historical structured reviews', () => {
    expect(
      toolResultEvent('consult', {
        type: 'advisor_advice',
        model: 'reviewer',
        text: 'Inspect the failing boundary.',
      }),
    ).toEqual({
      type: 'tool-result',
      id: 'consult',
      display: 'Inspect the failing boundary.',
    });
    expect(
      renderResultDisplay({
        type: 'advisor_review',
        verdict: 'Sound.',
        risks: 'None.',
        missingEvidence: 'Tests.',
        recommendation: 'Verify.',
      }),
    ).toContain('## Verdict\n\nSound.');
  });

  // 【補足】モデル本文（content）はテキストの差分（delta）イベントになる。
  it('maps content to text delta', () => {
    const map = createEventMapper();
    expect(
      map({ type: 'content', value: 'hello' } as unknown as AnyEv),
    ).toEqual([{ type: 'text', delta: 'hello' }]);
  });

  // 【補足】content に画像（inlineData: Base64 データ）を含むパートがあれば、テキストとは別の image イベントにする。
  it('maps content inlineData parts to image events', () => {
    const map = createEventMapper();
    expect(
      map({
        type: 'content',
        value: '',
        parts: [
          { text: 'look:' },
          { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
        ],
      } as unknown as AnyEv),
    ).toEqual([
      { type: 'text', delta: 'look:' },
      { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' },
    ]);
  });

  // 【補足】思考（thought）の出力中に本文が始まったら、先に thinking-end を出して思考ブロックを閉じる。
  // マッパーが「思考中かどうか」の状態を持っていることを確認するテスト。
  it('closes thought before first content', () => {
    const map = createEventMapper();
    expect(
      map({
        type: 'thought',
        value: { description: 'planning' },
      } as unknown as AnyEv),
    ).toEqual([{ type: 'thinking', delta: 'planning' }]);
    expect(
      map({ type: 'content', value: 'answer' } as unknown as AnyEv),
    ).toEqual([{ type: 'thinking-end' }, { type: 'text', delta: 'answer' }]);
  });

  // 【補足】ツール呼び出しの要求は tool-start（引数があれば tool-args も）に、応答は tool-end に変換される。
  it('maps tool request/response', () => {
    const map = createEventMapper();
    const s = map({
      type: 'tool_call_request',
      value: { callId: 'c1', name: 'shell' },
    } as unknown as AnyEv);
    expect(s).toEqual([
      { type: 'tool-start', id: 'c1', tool: 'shell', title: 'shell' },
    ]);
    // ink's `ui.showToolCallArgs` row reads the call's raw arguments, so they
    // ride the stream right behind the card that opens.
    // 日本語: Ink 版の `ui.showToolCallArgs` 設定で表示する行は呼び出しの生の引数を読むので、開いたカードの直後にストリームで流す。
    expect(
      map({
        type: 'tool_call_request',
        value: { callId: 'c2', name: 'shell', args: { command: 'ls -la' } },
      } as unknown as AnyEv),
    ).toEqual([
      { type: 'tool-start', id: 'c2', tool: 'shell', title: 'shell' },
      { type: 'tool-args', id: 'c2', args: '{"command":"ls -la"}' },
    ]);
    expect(
      map({
        type: 'tool_call_response',
        value: { callId: 'c1', error: undefined },
      } as unknown as AnyEv),
    ).toEqual([{ type: 'tool-end', id: 'c1', success: true, summary: 'ok' }]);
  });

  // 【補足】ファイル編集ツールの結果（fileDiff）は文字列化せず、diff 描画用の構造化データとして渡す。
  it('carries FileDiff resultDisplay as a structured diff payload', () => {
    const map = createEventMapper();
    const fileDiff = '@@ -1,1 +1,1 @@\n-old\n+new';
    const out = map({
      type: 'tool_call_response',
      value: {
        callId: 'c1',
        resultDisplay: { fileDiff, fileName: 'a.txt' },
      },
    } as unknown as AnyEv);
    expect(out).toEqual([
      {
        type: 'tool-result',
        id: 'c1',
        display: '',
        diff: { fileDiff, fileName: 'a.txt' },
      },
      { type: 'tool-end', id: 'c1', success: true, summary: 'ok' },
    ]);
  });

  // 【補足】TodoWrite ツールの結果（todo_list）は構造化された todos としてそのまま渡す。
  it('carries TodoWrite resultDisplay as a structured todos payload', () => {
    const map = createEventMapper();
    const out = map({
      type: 'tool_call_response',
      value: {
        callId: 'c1',
        resultDisplay: {
          type: 'todo_list',
          todos: [
            { id: 'a', content: 'A', status: 'in_progress' },
            { id: 'b', content: 'B', status: 'pending' },
            { id: 'c', content: 'C', status: 'completed' },
          ],
        },
      },
    } as unknown as AnyEv);
    expect(out[0]).toEqual({
      type: 'tool-result',
      id: 'c1',
      display: '',
      todos: [
        { id: 'a', content: 'A', status: 'in_progress' },
        { id: 'b', content: 'B', status: 'pending' },
        { id: 'c', content: 'C', status: 'completed' },
      ],
    });
  });

  // 【補足】不正な todo 項目（id がない・文字列など）は捨て、正しい項目だけ残す。外部（モデル）由来のデータへの防御。
  it('drops malformed todo entries but keeps valid ones', () => {
    const map = createEventMapper();
    const out = map({
      type: 'tool_call_response',
      value: {
        callId: 'c1',
        resultDisplay: {
          type: 'todo_list',
          todos: [
            { id: 'a', content: 'A', status: 'pending' },
            { content: 'no id' },
            'garbage',
          ],
        },
      },
    } as unknown as AnyEv);
    expect(out[0]).toEqual({
      type: 'tool-result',
      id: 'c1',
      display: '',
      todos: [{ id: 'a', content: 'A', status: 'pending' }],
    });
  });

  // 【補足】シェル出力の ANSI 色付きトークングリッドを構造化データとして渡す。不正な行は空行に置き換える。
  it('carries AnsiOutputDisplay as a structured token grid', () => {
    const map = createEventMapper();
    const grid = [
      [
        {
          text: 'ok',
          bold: true,
          italic: false,
          underline: false,
          dim: false,
          inverse: false,
          fg: '#00FF00',
          bg: '',
        },
      ],
      [],
    ];
    const out = map({
      type: 'tool_call_response',
      value: {
        callId: 'c1',
        resultDisplay: {
          ansiOutput: [...grid, ['nope' as unknown as object]],
          totalLines: 30,
          totalBytes: 4096,
        },
      },
    } as unknown as AnyEv);
    expect(out[0]).toEqual({
      type: 'tool-result',
      id: 'c1',
      display: '',
      ansi: {
        grid: [grid[0], grid[1], []],
        totalLines: 30,
        totalBytes: 4096,
      },
    });
  });

  // 【補足】「早すぎる完了（premature done）」の修正: core の finished は 1 回のモデル応答の終わりにすぎず、
  // ツール呼び出しが続く場合もある。そのため done（ターン終了）ではなく segment-end（区切り）に変換する。
  // 同時にリトライのカウントダウン表示を消す（retry-countdown-clear）。
  describe('finished (premature-done fix)', () => {
    it('maps finished(STOP) to a segment marker, not done', () => {
      const map = createEventMapper();
      expect(
        map({
          type: 'finished',
          value: { reason: 'STOP' },
        } as unknown as AnyEv),
      ).toEqual([{ type: 'retry-countdown-clear' }, { type: 'segment-end' }]);
    });

    it('maps finished without reason to a bare segment marker', () => {
      const map = createEventMapper();
      expect(map({ type: 'finished', value: {} } as unknown as AnyEv)).toEqual([
        { type: 'retry-countdown-clear' },
        { type: 'segment-end' },
      ]);
    });

    // 【補足】STOP 以外の終了理由（MAX_TOKENS など）では、Ink 版と同じ「途中で切れた」警告文を出す。
    it('warns on non-STOP finish reasons (ink truncation copy)', () => {
      const map = createEventMapper();
      const out = map({
        type: 'finished',
        value: { reason: 'MAX_TOKENS' },
      } as unknown as AnyEv);
      expect(out).toContainEqual({ type: 'segment-end' });
      expect(out).toContainEqual({
        type: 'info',
        text: '⚠  Response truncated due to token limits.',
      });
    });

    it('warns on safety finish reasons', () => {
      const map = createEventMapper();
      const out = map({
        type: 'finished',
        value: { reason: 'IMAGE_SAFETY' },
      } as unknown as AnyEv);
      expect(out).toContainEqual({
        type: 'info',
        text: '⚠  Response stopped due to image safety violations.',
      });
    });

    // 【補足】安全性による停止では、プロバイダーが返した拒否メッセージ（finishMessage）があればそれを優先して表示する。
    it('prefers the provider refusal message', () => {
      const map = createEventMapper();
      const out = map({
        type: 'finished',
        value: {
          reason: 'SAFETY',
          finishMessage: 'Response refused due to cyber-related safety policy.',
        },
      } as unknown as AnyEv);
      expect(out).toContainEqual({
        type: 'info',
        text: '⚠  Response refused due to cyber-related safety policy.',
      });
    });

    // 【補足】安全性以外の理由ではプロバイダーの文言を表示せず、用意した定型文を使う（外部由来テキストをそのまま出さない）。
    it('keeps the curated notice when a non-safety reason carries provider text', () => {
      const map = createEventMapper();
      const out = map({
        type: 'finished',
        value: {
          reason: 'MAX_TOKENS',
          finishMessage: 'Provider-authored stop detail.',
        },
      } as unknown as AnyEv);
      expect(out).toContainEqual({
        type: 'info',
        text: '⚠  Response truncated due to token limits.',
      });
      expect(
        out.some(
          (item) =>
            item.type === 'info' && item.text.includes('Provider-authored'),
        ),
      ).toBe(false);
    });
  });

  // 【補足】エラーイベント。formatError（parseAndFormatApiError を差し込む口）がなければ生のメッセージ、あれば整形結果を表示し、
  // Ctrl+Y で再試行できるヒントを付ける。
  describe('error events', () => {
    it('falls back to the raw message without a formatter', () => {
      const map = createEventMapper();
      const out = map({
        type: 'error',
        value: { error: { message: 'boom' } },
      } as unknown as AnyEv);
      expect(out).toEqual([
        { type: 'retry-countdown-clear' },
        {
          type: 'error',
          text: 'boom',
          hint: 'Press Ctrl+Y to retry',
        },
      ]);
    });

    it('uses the context formatError (parseAndFormatApiError seam)', () => {
      const map = createEventMapper({
        formatError: () => '[API Error: 429]',
      });
      const out = map({
        type: 'error',
        value: { error: { message: 'quota', status: 429 } },
      } as unknown as AnyEv);
      expect(out).toEqual([
        { type: 'retry-countdown-clear' },
        {
          type: 'error',
          text: '[API Error: 429]',
          hint: 'Press Ctrl+Y to retry',
        },
      ]);
    });
  });

  // 【補足】以前は変換されずに捨てられていた core イベント群の検証（圧縮・リトライ・モデル切り替え・上限超過・ループ検出・フックなど）。
  describe('previously dropped core events', () => {
    // ink parity: useGeminiStream's handleChatCompressionEvent adds a
    // `type: 'info'` history item (InfoMessage row) for auto-compact.
    // 日本語: Ink 版との互換。useGeminiStream の handleChatCompressionEvent は自動圧縮（auto-compact）時に
    // `type: 'info'` の履歴項目（InfoMessage 行）を追加する。
    it('maps chat_compressed to an info notice with token counts', () => {
      const map = createEventMapper({ getModelName: () => 'qwen3-max' });
      const out = map({
        type: 'chat_compressed',
        value: { originalTokenCount: 1200, newTokenCount: 300 },
      } as unknown as AnyEv);
      expect(out).toEqual([
        { type: 'retry-countdown-clear' },
        {
          type: 'info',
          text:
            'IMPORTANT: This conversation approached the input token limit for qwen3-max. ' +
            'A compressed context will be sent for future messages (compressed from: ' +
            '1200 to 300 tokens).',
        },
      ]);
    });

    // 【補足】画像（スクリーンショット）の蓄積による圧縮では専用の説明文と警告を表示する。
    it('labels image-overflow compaction triggers', () => {
      const map = createEventMapper({ getModelName: () => 'm' });
      const out = map({
        type: 'chat_compressed',
        value: {
          originalTokenCount: 10,
          newTokenCount: 5,
          triggerReason: 'image_overflow',
          warning: 'screenshots dropped',
        },
      } as unknown as AnyEv);
      expect(out).toEqual([
        { type: 'retry-countdown-clear' },
        {
          type: 'info',
          text: expect.stringContaining(
            'accumulated enough tool screenshots to trigger compaction for m',
          ),
        },
      ]);
      expect((out[1] as { text: string }).text).toContain(
        '\n⚠️ screenshots dropped',
      );
    });

    // 【補足】リトライイベントは、待ち時間・試行回数などを持つカウントダウン表示イベントになる。
    // skipDelay は待機をスキップするコールバックで、UI からキー操作で呼べるようにそのまま渡す。
    it('maps retry with retryInfo to a structured countdown event', () => {
      const map = createEventMapper();
      const skipDelay = () => {};
      const out = map({
        type: 'retry',
        retryInfo: {
          attempt: 2,
          maxRetries: 3,
          delayMs: 4200,
          message: 'rate limited',
          skipDelay,
        },
      } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'retry-countdown',
          attempt: 2,
          maxRetries: 3,
          delayMs: 4200,
          message: 'rate limited',
          skipDelay,
          isContinuation: undefined,
        },
      ]);
    });

    // 【補足】continuation（応答の続きを取りに行く）リトライでは isContinuation をそのまま渡す。
    it('maps a continuation retry, passing isContinuation through', () => {
      const map = createEventMapper();
      const out = map({
        type: 'retry',
        retryInfo: { attempt: 1, maxRetries: 3, delayMs: 5000 },
        isContinuation: true,
      } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'retry-countdown',
          attempt: 1,
          maxRetries: 3,
          delayMs: 5000,
          message: undefined,
          skipDelay: undefined,
          isContinuation: true,
        },
      ]);
    });

    it('maps retry without retryInfo to a countdown clear (ink parity)', () => {
      const map = createEventMapper();
      expect(map({ type: 'retry' } as unknown as AnyEv)).toEqual([
        { type: 'retry-countdown-clear' },
      ]);
    });

    it('forwards isContinuation on the countdown clear (R2-50)', () => {
      // Core's continuation/recovery retries carry isContinuation without
      // retryInfo; the backend keys keep-vs-discard on it like ink does.
      // 日本語: core の継続／回復リトライは retryInfo なしで isContinuation を持つ。バックエンドは Ink 版と同様に、
      // これを見て途中までの出力を残すか捨てるかを決める。
      const map = createEventMapper();
      expect(
        map({ type: 'retry', isContinuation: true } as unknown as AnyEv),
      ).toEqual([{ type: 'retry-countdown-clear', isContinuation: true }]);
    });

    // 【補足】推定値のトークン数には「~」を付ける（Ink 版の formatCount と同じ）。
    it('marks estimated token counts with ~ (R2-3, ink formatCount parity)', () => {
      const map = createEventMapper({ getModelName: () => 'm' });
      const out = map({
        type: 'chat_compressed',
        value: {
          originalTokenCount: 1200,
          newTokenCount: 300,
          newTokenCountIsEstimated: true,
        },
      } as unknown as AnyEv);
      expect((out[1] as { text: string }).text).toContain('~300');
      expect((out[1] as { text: string }).text).not.toContain('~1200');
    });

    // 【補足】モデルが使えず別モデルへ切り替えた（fallback）ことを通知する。
    it('maps model_fallback to a retry clear + info notice', () => {
      const map = createEventMapper();
      const out = map({
        type: 'model_fallback',
        fromModel: 'qwen3-coder',
        toModel: 'qwen3-max',
      } as unknown as AnyEv);
      expect(out).toEqual([
        { type: 'retry-countdown-clear' },
        {
          type: 'info',
          text: 'Model qwen3-coder unavailable, falling back to qwen3-max',
        },
      ]);
    });

    // 【補足】セッションのトークン上限超過は、エラーと対処法（/clear・設定の sessionTokenLimit・/compress）を表示する。
    it('maps session_token_limit_exceeded to error + solutions', () => {
      const map = createEventMapper();
      const out = map({
        type: 'session_token_limit_exceeded',
        value: { currentTokens: 130000, limit: 128000, message: '' },
      } as unknown as AnyEv);
      expect(out).toHaveLength(1);
      const item = out[0] as { type: string; text: string };
      expect(item.type).toBe('error');
      expect(item.text).toContain('✗ Session token limit exceeded:');
      expect(item.text).toContain('Use /clear command');
      expect(item.text).toContain('"sessionTokenLimit"');
      expect(item.text).toContain('Use /compress command');
    });

    it('maps max_session_turns with the configured limit', () => {
      const map = createEventMapper({ getMaxSessionTurns: () => 42 });
      const out = map({ type: 'max_session_turns' } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'info',
          text:
            'The session has reached the maximum number of turns: 42. ' +
            'Please update this limit in your setting.json file.',
        },
      ]);
    });

    // 【補足】ループ検出（同じツール呼び出しの繰り返しなど）で処理を止めたことを警告する。
    it('maps loop_detected to the halt warning text', () => {
      const map = createEventMapper();
      const out = map({ type: 'loop_detected' } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'info',
          text:
            'A potential loop was detected. This can happen due to repetitive ' +
            'tool calls or other model behavior. The request has been halted.',
        },
      ]);
    });

    // 【補足】原因が分かるループ検出（1 ターンのツール呼び出し上限など）では、ヘッドレスモードと同じ詳しい説明を出す。
    it('maps a loop_detected with a known cause to the headless explanation', () => {
      const map = createEventMapper();
      const out = map({
        type: 'loop_detected',
        value: {
          loopType: 'turn_tool_call_cap',
          loopReason: 'explicit_cap',
          toolCallCount: 4,
          toolCallLimit: 3,
        },
      } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'info',
          text: expect.stringContaining(
            'the per-turn tool-call limit set by `model.maxToolCallsPerTurn` (3)',
          ),
        },
      ]);
    });

    it('maps user_cancelled to a retry clear + info notice', () => {
      const map = createEventMapper();
      const out = map({ type: 'user_cancelled' } as unknown as AnyEv);
      expect(out).toEqual([
        { type: 'retry-countdown-clear' },
        { type: 'info', text: 'User cancelled the request.' },
      ]);
    });

    it('maps citation to an info text (no citation surface yet)', () => {
      const map = createEventMapper();
      const out = map({
        type: 'citation',
        value: 'Sources: [1] https://example.com',
      } as unknown as AnyEv);
      expect(out).toEqual([
        { type: 'info', text: 'Sources: [1] https://example.com' },
      ]);
    });

    // 【補足】フックが返したシステムメッセージは stop-hook-message（Markdown 表示）になる。
    it('maps hook_system_message to a stop-hook markdown message', () => {
      const map = createEventMapper();
      const out = map({
        type: 'hook_system_message',
        value: 'run the tests',
      } as unknown as AnyEv);
      expect(out).toEqual([
        { type: 'stop-hook-message', message: 'run the tests' },
      ]);
    });

    it('maps goal_settlement_failed to a warning', () => {
      const map = createEventMapper();
      const out = map({
        type: 'goal_settlement_failed',
        value: 'The approved Goal could not be started.',
      } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'warning',
          text: 'The approved Goal could not be started.',
        },
      ]);
    });

    // 【補足】UserPromptSubmit フックがプロンプトをブロックした場合、理由と元のプロンプトを表示する。
    // canonicalHistoryItem は、保存・再開（チェックポイント）用に整形前の正規の履歴項目を持たせたもの。
    it('maps user_prompt_submit_blocked to reason + original prompt', () => {
      const map = createEventMapper();
      const out = map({
        type: 'user_prompt_submit_blocked',
        value: { reason: 'blocked by policy', originalPrompt: 'do it' },
      } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'warning',
          text:
            '✕ UserPromptSubmit operation blocked by hook:\nblocked by policy\n\n' +
            'Original prompt: do it',
          canonicalHistoryItem: {
            id: expect.any(Number),
            type: 'user_prompt_submit_blocked',
            reason: 'blocked by policy',
            originalPrompt: 'do it',
          },
        },
      ]);
    });

    // 【補足】表示する元プロンプトは sanitizeSensitiveText で API キーなどの秘密情報を伏せ字にする（R1-79）。
    it('redacts the echoed prompt through sanitizeSensitiveText (R1-79)', () => {
      const map = createEventMapper();
      const out = map({
        type: 'user_prompt_submit_blocked',
        value: {
          reason: 'blocked by policy',
          originalPrompt: 'sk-abcdefghijklmnopqrstuvw run the deploy',
        },
      } as unknown as AnyEv);
      expect(out[0]).toMatchObject({ type: 'warning' });
      const text = (out[0] as { text: string }).text;
      expect(text).not.toContain('sk-abcdefghijklmnopqrstuvw');
    });

    // 【補足】表示する元プロンプトは 200 文字（末尾 ... を含む）で切り詰める。
    it('truncates the echoed prompt at 200 chars (R1-79)', () => {
      const map = createEventMapper();
      const long = 'x'.repeat(300);
      const out = map({
        type: 'user_prompt_submit_blocked',
        value: { reason: 'blocked', originalPrompt: long },
      } as unknown as AnyEv);
      const text = (out[0] as { text: string }).text;
      const echoed = text.slice(
        text.lastIndexOf('Original prompt: ') + 'Original prompt: '.length,
      );
      expect(echoed.length).toBe(200);
      expect(echoed.endsWith('...')).toBe(true);
    });

    // 【補足】Stop フックが繰り返し実行された（ループ）場合、最後の失敗理由を表示する。
    it('maps stop_hook_loop to the hook error text', () => {
      const map = createEventMapper();
      const out = map({
        type: 'stop_hook_loop',
        value: {
          iterationCount: 3,
          reasons: ['first', 'last failure'],
          stopHookCount: 2,
        },
      } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'info',
          text: 'Ran 2 stop hooks\n  ⎿  Stop hook error: last failure',
          canonicalHistoryItem: {
            id: expect.any(Number),
            type: 'stop_hook_loop',
            iterationCount: 3,
            reasons: ['first', 'last failure'],
            stopHookCount: 2,
          },
        },
      ]);
    });
  });

  // 【補足】ゴール（/goal 機能: 達成条件を設定してエージェントに作業を続けさせる）の状態イベントの変換。
  describe('goal events', () => {
    // ink parity: addItem({type: 'goal_state', snapshot, cause}) renders via
    // GoalStatusMessage (GoalStateCard) — the adapter passes the snapshot
    // through untouched.
    // 日本語: Ink 版との互換。addItem({type: 'goal_state', snapshot, cause}) は GoalStatusMessage（GoalStateCard）で描画される。
    // アダプターはスナップショットを手を加えずにそのまま渡す。
    it('maps goal_state with a displayable cause to a goal event', () => {
      const map = createEventMapper();
      const snapshot = {
        goal: {
          objective: 'ship it',
          status: 'active',
          turnCount: 2,
        },
        activity: 'running',
      };
      const out = map({
        type: 'goal_state',
        value: snapshot,
        cause: 'create',
      } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'goal',
          snapshot,
          cause: 'create',
          canonicalHistoryItem: {
            id: expect.any(Number),
            type: 'goal_state',
            snapshot,
            cause: 'create',
          },
        },
      ]);
      const canonical = out[0].canonicalHistoryItem;
      expect(canonical && 'snapshot' in canonical && canonical.snapshot).toBe(
        snapshot,
      );
    });

    // 【補足】表示対象でない原因（ターン終了ごとの更新など）では何も出さない。毎ターン表示されると画面が埋まるため。
    it('stays silent for non-displayable causes', () => {
      const map = createEventMapper();
      expect(
        map({
          type: 'goal_state',
          value: {
            goal: { objective: 'ship it', status: 'active', turnCount: 3 },
            activity: 'running',
          },
          cause: 'turn_finished',
        } as unknown as AnyEv),
      ).toEqual([]);
    });

    it('stays silent when cause is missing (ink parity)', () => {
      const map = createEventMapper();
      expect(
        map({
          type: 'goal_state',
          value: { goal: { objective: 'ship it', status: 'active' } },
        } as unknown as AnyEv),
      ).toEqual([]);
    });

    // 【補足】同じスナップショットが続いても重複除去はしない（Ink 版と同じ）。
    it('does not dedupe consecutive displayable snapshots (ink parity)', () => {
      const map = createEventMapper();
      const value = { goal: { objective: 'ship it', status: 'active' } };
      const first = map({
        type: 'goal_state',
        value,
        cause: 'create',
      } as unknown as AnyEv);
      const again = map({
        type: 'goal_state',
        value,
        cause: 'resume',
      } as unknown as AnyEv);
      expect(first).toHaveLength(1);
      expect(again).toHaveLength(1);
    });

    it('maps goal cleared (null goal + clear cause)', () => {
      const map = createEventMapper();
      const out = map({
        type: 'goal_state',
        value: { goal: null },
        cause: 'clear',
      } as unknown as AnyEv);
      expect(out).toEqual([
        {
          type: 'goal',
          snapshot: { goal: null },
          cause: 'clear',
          canonicalHistoryItem: {
            id: expect.any(Number),
            type: 'goal_state',
            snapshot: { goal: null },
            cause: 'clear',
          },
        },
      ]);
    });

    // 【補足】未知のイベント型は無視して空配列を返す（例外にしない）。core 側にイベントが増えても UI が壊れないようにするため。
    it('ignores an event type it does not know', () => {
      const map = createEventMapper();
      expect(
        map({
          type: 'active_goal',
          value: { condition: 'all tests green', iterations: 1 },
        } as unknown as AnyEv),
      ).toEqual([]);
    });
  });

  it('stringifies AnsiOutputDisplay live shell output', () => {
    expect(
      renderResultDisplay({
        ansiOutput: [
          [{ text: 'hello ' }, { text: 'world' }],
          [{ text: 'line2' }],
        ],
      }),
    ).toBe('hello world\nline2');
  });

  // 【補足】引用（citation）の表示は設定 showCitations() で切り替えられる（R1-20）。
  describe('citation visibility gate (R1-20)', () => {
    it('suppresses citations when showCitations() is false', () => {
      const map = createEventMapper({ showCitations: () => false });
      expect(
        map({
          type: 'citation',
          value: 'Sources: [1] https://example.com',
        } as unknown as AnyEv),
      ).toEqual([]);
    });

    it('still shows citations when showCitations() is true', () => {
      const map = createEventMapper({ showCitations: () => true });
      expect(
        map({
          type: 'citation',
          value: 'Sources: [1] https://example.com',
        } as unknown as AnyEv),
      ).toEqual([{ type: 'info', text: 'Sources: [1] https://example.com' }]);
    });
  });

  // 【補足】さまざまな構造化ツール結果（計画・チーム結果・サブエージェント実行・指摘一覧・画像・MCP 進捗・シェル結果など）を
  // 1 行〜数行の表示文字列に変換するときの文言を固定する。
  describe('renderResultDisplay structured displays (R1-66/68)', () => {
    it('renders plan_summary as message + plan', () => {
      expect(
        renderResultDisplay({
          type: 'plan_summary',
          message: 'User approved.',
          plan: 'step 1',
        }),
      ).toBe('User approved.\nstep 1');
    });

    it('renders nothing for team_result and task_list', () => {
      expect(renderResultDisplay({ type: 'team_result', summary: 'x' })).toBe(
        '',
      );
      expect(renderResultDisplay({ type: 'task_list', message: 'y' })).toBe('');
    });

    it('renders vision_bridge_notice as summary + notice (R2-39)', () => {
      expect(
        renderResultDisplay({
          type: 'vision_bridge_notice',
          summary: 'S',
          notice: 'N',
        }),
      ).toBe('S\nN');
    });

    // 【補足】サブエージェント（task ツール）の実行結果は Ink 版と同じ 1 行の要約（ツール数・サブエージェント数・時間・トークン数）になる。
    it('renders task_execution as ink one-line summary (R1-68)', () => {
      expect(
        renderResultDisplay({
          type: 'task_execution',
          subagentName: 'reviewer',
          taskDescription: 'check imports',
          status: 'completed',
          terminateReason: 'done',
          result: 'all good',
          executionSummary: {
            totalToolCalls: 5,
            totalDurationMs: 12_000,
            outputTokens: 2400,
            toolUsage: [
              { name: 'read-file', success: 5, failure: 0 },
              { name: 'task', success: 2, failure: 1 },
            ],
          },
          toolCalls: [
            {
              callId: 'c1',
              name: 'read-file',
              status: 'success',
              responseParts: [{ inlineData: { data: 'a'.repeat(100) } }],
            },
          ],
        }),
      ).toBe(
        ' ✔ reviewer: check imports · 5 tools · 2 sub-agents · 12s · 2.4k tokens',
      );
    });

    // 【補足】実行中のサブエージェントは別の一覧（roster）に表示されるので、結果としては何も描画しない。
    it('renders nothing for a task_execution that is still running', () => {
      expect(
        renderResultDisplay({
          type: 'task_execution',
          subagentName: 'reviewer',
          taskDescription: 'check imports',
          status: 'running',
          result: 'partial answer',
        }),
      ).toBe('');
    });

    it('appends the terminate reason only when the subagent did not complete', () => {
      expect(
        renderResultDisplay({
          type: 'task_execution',
          subagentName: 'reviewer',
          taskDescription: 'check imports',
          status: 'failed',
          terminateReason: 'model error',
          executionSummary: { totalToolCalls: 1, totalDurationMs: 900 },
        }),
      ).toBe(' ✖ reviewer: check imports · 1 tool · 900ms · model error');
    });

    it('renders findings_list as a count summary (R1-68)', () => {
      expect(
        renderResultDisplay({
          type: 'findings_list',
          level: 'high',
          findings: [{}, {}, {}],
        }),
      ).toBe('3 finding(s) (high)');
      expect(
        renderResultDisplay({
          type: 'findings_list',
          findings: [{}],
          omittedFindings: 2,
        }),
      ).toBe('1 finding(s)\n2 additional finding(s) were omitted.');
    });

    it('renders terminal_image as a file-path note (R1-68)', () => {
      expect(
        renderResultDisplay({
          type: 'terminal_image',
          filePath: '/tmp/chart.png',
          mimeType: 'image/png',
        }),
      ).toBe('[terminal image] /tmp/chart.png');
    });

    it('renders mcp_tool_progress with the ink spinner line', () => {
      expect(
        renderResultDisplay({
          type: 'mcp_tool_progress',
          progress: 5,
          total: 10,
        }),
      ).toBe('◌ [5/10] Progress: 5');
      expect(
        renderResultDisplay({
          type: 'mcp_tool_progress',
          progress: 2,
          message: 'working',
        }),
      ).toBe('◌ [2] working');
    });

    it('renders structured shell results as their display text', () => {
      expect(
        renderResultDisplay({
          type: 'shell_result',
          version: 1,
          text: 'Health check complete',
          output: 'raw stdout must not replace display text',
          directory: '/workspace',
          exitCode: 0,
          signal: null,
          pid: 42,
          error: null,
          outcome: 'completed',
          notices: [],
          truncated: false,
          outputFiles: [],
        }),
      ).toBe('Health check complete');
    });

    it('renders structured question answers as their display text', () => {
      expect(
        renderResultDisplay({
          type: 'ask_user_question_answers',
          text: 'Deploy where?\nStaging',
          answers: [{ question: 'Deploy where?', answer: 'Staging' }],
        }),
      ).toBe('Deploy where?\nStaging');
    });

    // 【補足】MCP アプリの結果は HTML を表示せず（漏洩・表示崩れ防止）、代替テキストだけを使う。
    it('renders mcp_app with its fallbackText only', () => {
      expect(
        renderResultDisplay({
          type: 'mcp_app',
          html: '<b>must not leak</b>',
          fallbackText: 'app fallback',
        }),
      ).toBe('app fallback');
    });
  });

  // 【補足】toolResultEvent がどのペイロード（todos / subagentSummary / テキスト）を優先して載せるかの検証。
  describe('toolResultEvent payload precedence', () => {
    it('keeps a todo list structured instead of flattening it to JSON', () => {
      const todos = [
        { id: '1', content: 'write the design', status: 'completed' },
        { id: '2', content: 'run the matrix', status: 'in_progress' },
      ];
      expect(toolResultEvent('c1', { type: 'todo_list', todos })).toEqual({
        type: 'tool-result',
        id: 'c1',
        display: '',
        todos,
      });
    });

    it('keeps a terminal subagent summary structured for its coloured runs', () => {
      expect(
        toolResultEvent('c1', {
          type: 'task_execution',
          subagentName: 'reviewer',
          taskDescription: 'check imports',
          status: 'cancelled',
          terminateReason: 'interrupted',
          executionSummary: { totalToolCalls: 2 },
        }),
      ).toEqual({
        type: 'tool-result',
        id: 'c1',
        display: '',
        subagentSummary: {
          glyph: '✖',
          tone: 'warning',
          prefix: 'reviewer: ',
          rest: 'check imports · 2 tools · interrupted',
        },
      });
    });

    it('leaves a running subagent to the roster, structured or not', () => {
      expect(
        toolResultEvent('c1', { type: 'task_execution', status: 'running' }),
      ).toBe(null);
    });

    it('falls back to the flattened text, and to no event at all', () => {
      expect(toolResultEvent('c1', 'plain')).toEqual({
        type: 'tool-result',
        id: 'c1',
        display: 'plain',
      });
      expect(toolResultEvent('c1', { type: 'task_list', message: 'y' })).toBe(
        null,
      );
    });

    // 【補足】画像を説明文に置き換えた旨の通知（vision-bridge notice）は、どのペイロードが選ばれても付いてくる。
    it('rides the vision-bridge notice on whichever payload wins', () => {
      expect(
        toolResultEvent('c1', { type: 'todo_list', todos: [] }, 'bridged 2'),
      ).toEqual({
        type: 'tool-result',
        id: 'c1',
        display: '',
        todos: [],
        visionBridgeNotice: 'bridged 2',
      });
    });
  });
});

// 【補足】チェックポイント（セッション保存）用の canonicalHistoryItem には、表示用に整形・切り詰める前の
// 生のデータ（長いプロンプトやゴールのスナップショットそのもの）が入ることを確認する。
// toBe(snapshot) は同じオブジェクト参照であること（Java の == 相当）を確かめている。
it('keeps unformatted blocked, stop-loop and full goal payloads for checkpoints', () => {
  const mapper = createEventMapper();
  const blocked = {
    reason: 'denied',
    originalPrompt: 'sensitive-original-'.repeat(30),
  };
  const loop = {
    iterationCount: 3,
    reasons: ['first', 'last'],
    stopHookCount: 2,
  };
  const snapshot = emptyGoalSnapshot();
  snapshot.clearedGoal = {
    goalId: 'previous-goal',
    revision: 4,
    updatedAt: 123,
  };
  const blockedEvent = mapper({
    type: 'user_prompt_submit_blocked',
    value: blocked,
  } as unknown as AnyEv).at(-1)!;
  const loopEvent = mapper({
    type: 'stop_hook_loop',
    value: loop,
  } as unknown as AnyEv).at(-1)!;
  const goalEvent = mapper({
    type: 'goal_state',
    value: snapshot,
    cause: 'create',
  } as unknown as AnyEv).at(-1)!;
  expect(blockedEvent.canonicalHistoryItem).toEqual({
    id: expect.any(Number),
    type: 'user_prompt_submit_blocked',
    ...blocked,
  });
  expect(loopEvent.canonicalHistoryItem).toEqual({
    id: expect.any(Number),
    type: 'stop_hook_loop',
    ...loop,
  });
  expect(goalEvent.canonicalHistoryItem).toEqual({
    id: expect.any(Number),
    type: 'goal_state',
    snapshot,
    cause: 'create',
  });
  expect(
    goalEvent.canonicalHistoryItem &&
      'snapshot' in goalEvent.canonicalHistoryItem &&
      goalEvent.canonicalHistoryItem.snapshot,
  ).toBe(snapshot);
});

// 【補足】ネイティブ履歴を再生（セッション復元）した後でも、最初のモデルイベントに割り当てる履歴 id が
// 復元済みの id と衝突しないこと（負の方向に採番され、既存より小さい値になる）を確認する。
it('allocates a distinct source for the first model event after replaying native history', () => {
  const original = { id: -1000000, type: 'info' as const, text: 'restored' };
  const restored = foldLiveEvent([], {
    type: 'info',
    text: original.text,
    historyId: original.id,
    canonicalHistoryItem: original,
  });
  const mapper = createEventMapper();
  const event = mapper({
    type: 'goal_state',
    value: emptyGoalSnapshot(),
    cause: 'create',
  } as unknown as AnyEv).at(-1)!;
  expect(event.canonicalHistoryItem!.id).toBeLessThan(original.id);
  expect(
    snapshotCanonicalHistory(foldLiveEvent(restored, event)).map(
      (item) => item.id,
    ),
  ).toEqual([original.id, event.canonicalHistoryItem!.id]);
});
