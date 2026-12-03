/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderWithProviders } from '../../test-utils/render.js';
import { SessionPreview } from './SessionPreview.js';

// 【補足】このファイルの役割: SessionPreview（/resume のセッション選択画面 SessionPicker.tsx から開く、
// 過去セッションの会話内容をプレビュー表示する画面）のテスト。
// 検証項目: 読み込み中表示 → 読み込み後の全メッセージ描画、思考（thinking）内容の全文表示、
// フッターのメタ情報（メッセージ数・時刻・Git ブランチ）、Esc で戻る / Enter で再開（resume）。
//
// 【補足】各テスト前に process.stdout の端末サイズを 80x24 に固定する。
// コンポーネントは端末幅・高さからレイアウトを決めるため、実行環境に依存しない結果にするのが目的。
// configurable: true にしておくと後から再定義できる（Java のリフレクションで final を外すのに近い）。
beforeEach(() => {
  Object.defineProperty(process.stdout, 'columns', {
    value: 80,
    configurable: true,
  });
  Object.defineProperty(process.stdout, 'rows', {
    value: 24,
    configurable: true,
  });
});

afterEach(() => vi.clearAllMocks());

// 【補足】非同期の読み込み（Promise の解決）と再描画が終わるまで実時間で少し待つヘルパー。
const wait = (ms = 50) => new Promise((r) => setTimeout(r, ms));

// 【補足】セッション保存サービス（core の SessionService 相当）の最小限のモックを作る。
// loadSession() が指定データ（または渡された Promise そのもの）を返すようにし、
// 未解決の Promise を渡せば「読み込み中のまま」の状態を再現できる。
// `as never` は SessionService 型の全メソッドを用意せずに props へ渡すための強制キャスト。
function mockService(resolved: unknown) {
  return {
    loadSession: vi
      .fn()
      .mockReturnValue(
        resolved instanceof Promise ? resolved : Promise.resolve(resolved),
      ),
    listSessions: vi.fn(),
    loadLastSession: vi.fn(),
  } as never;
}

// 【補足】loadSession() が返す「再開用セッションデータ（ResumedSessionData）」の偽データを作る。
// ユーザー発言 1 件（PREVIEW-MARKER）とアシスタント応答 1 件の会話で、
// parentUuid によって発言同士が親子（連鎖）でつながる構造になっている。
// assistantParts を差し替えると、思考（thought: true）を含む応答なども再現できる。
// role: 'model' は Gemini API 形式の名残で、アシスタント側の発言を表す。
function fakeResumedData(
  assistantParts: Array<{ text: string; thought?: boolean }> = [
    { text: 'Hi from assistant REPLY-MARKER' },
  ],
) {
  return {
    conversation: {
      sessionId: 's1',
      projectHash: 'h',
      startTime: '2026-01-01T00:00:00.000Z',
      lastUpdated: '2026-01-01T00:00:00.000Z',
      messages: [
        {
          uuid: 'u1',
          parentUuid: null,
          sessionId: 's1',
          timestamp: '2026-01-01T00:00:00.000Z',
          type: 'user',
          cwd: '/tmp',
          version: 'test',
          message: {
            role: 'user',
            parts: [{ text: 'Hello world PREVIEW-MARKER' }],
          },
        },
        {
          uuid: 'u2',
          parentUuid: 'u1',
          sessionId: 's1',
          timestamp: '2026-01-01T00:00:01.000Z',
          type: 'assistant',
          cwd: '/tmp',
          version: 'test',
          message: {
            role: 'model',
            parts: assistantParts,
          },
        },
      ],
    },
    filePath: '/tmp/s1.jsonl',
    lastCompletedUuid: 'u2',
  };
}

describe('SessionPreview', () => {
  it('shows loading state before data arrives', () => {
    const svc = mockService(new Promise(() => {})); // never resolves （永久に解決しない）
    const { lastFrame } = renderWithProviders(
      <SessionPreview
        sessionService={svc}
        sessionId="s1"
        sessionTitle="My session"
        onExit={vi.fn()}
        onResume={vi.fn()}
      />,
    );
    expect(lastFrame()).toContain('Loading session preview');
  });

  it('renders all messages after load', async () => {
    const svc = mockService(fakeResumedData());
    const { lastFrame } = renderWithProviders(
      <SessionPreview
        sessionService={svc}
        sessionId="s1"
        sessionTitle="My session"
        onExit={vi.fn()}
        onResume={vi.fn()}
      />,
    );
    await wait(100);
    const frame = lastFrame() ?? '';
    expect(frame).toContain('PREVIEW-MARKER');
    expect(frame).toContain('REPLY-MARKER');
  });

  // 【補足】モデルの思考（thinking / thought: true の part）が 40 行あっても省略されずに全行表示され、
  // その後に最終回答が続き、タイトル（My session）が思考より上に表示されることを検証する。
  // プレビューでは過去の推論過程も確認できる必要があるため、折りたたみをしない仕様。
  it('renders full resumed thinking content after load', async () => {
    const thinkingText = Array.from(
      { length: 40 },
      (_, index) => `RESUMED-THINKING-LINE-${index + 1}`,
    ).join('\n');
    const svc = mockService(
      fakeResumedData([
        { text: thinkingText, thought: true },
        { text: 'FINAL-ANSWER-MARKER' },
      ]),
    );
    const { lastFrame } = renderWithProviders(
      <SessionPreview
        sessionService={svc}
        sessionId="s1"
        sessionTitle="My session"
        onExit={vi.fn()}
        onResume={vi.fn()}
      />,
    );
    await wait(100);
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Thinking…');
    expect(frame).toContain('RESUMED-THINKING-LINE-1');
    expect(frame).toContain('RESUMED-THINKING-LINE-40');
    expect(frame).toContain('FINAL-ANSWER-MARKER');
    expect(frame.indexOf('My session')).toBeLessThan(
      frame.indexOf('RESUMED-THINKING-LINE-1'),
    );
  });

  it('renders footer metadata (messageCount · time · branch)', async () => {
    const svc = mockService(fakeResumedData());
    const { lastFrame } = renderWithProviders(
      <SessionPreview
        sessionService={svc}
        sessionId="s1"
        sessionTitle="My session"
        messageCount={42}
        mtime={Date.now() - 60_000}
        gitBranch="feat/preview"
        onExit={vi.fn()}
        onResume={vi.fn()}
      />,
    );
    await wait(100);
    const frame = lastFrame() ?? '';
    expect(frame).toMatch(/42\s*messages/);
    expect(frame).toContain('feat/preview');
  });

  it('falls back to count from loaded conversation when messageCount prop is absent', async () => {
    // listSessions() now omits messageCount, so the picker passes undefined
    // through to SessionPreview. The footer must still show a count, derived
    // from the loaded ResumedSessionData using unique user/assistant UUIDs.
    //
    // 日本語
    // listSessions() は現在 messageCount を返さないため、セッション選択画面は undefined のまま
    // SessionPreview に渡してくる。それでもフッターには件数を表示しなければならず、
    // 読み込んだ ResumedSessionData のユーザー/アシスタント発言の一意な UUID 数から算出する。
    // 【補足】このテストデータでは発言 2 件なので「2 messages」となり、「undefined」が表示されないことも確認する。
    const svc = mockService(fakeResumedData());
    const { lastFrame } = renderWithProviders(
      <SessionPreview
        sessionService={svc}
        sessionId="s1"
        sessionTitle="My session"
        onExit={vi.fn()}
        onResume={vi.fn()}
      />,
    );
    await wait(100);
    const frame = lastFrame() ?? '';
    expect(frame).toMatch(/2\s*messages/);
    expect(frame).not.toContain('undefined');
  });

  // 【補足】ここからはキー操作の検証。renderWithProviders が返す stdin に生の文字列を書き込むことで、
  // 実際のキー入力処理（KeypressContext → useKeypress）を通した end-to-end に近い形で確かめている。
  it('calls onExit when Escape is pressed', async () => {
    const onExit = vi.fn();
    const svc = mockService(fakeResumedData());
    const { stdin } = renderWithProviders(
      <SessionPreview
        sessionService={svc}
        sessionId="s1"
        sessionTitle="My session"
        onExit={onExit}
        onResume={vi.fn()}
      />,
    );
    await wait(100);
    stdin.write('\u001B'); // ESC （Esc キーの制御文字）
    await wait(50);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('calls onResume(sessionId) when Enter is pressed', async () => {
    const onResume = vi.fn();
    const svc = mockService(fakeResumedData());
    const { stdin } = renderWithProviders(
      <SessionPreview
        sessionService={svc}
        sessionId="s1"
        sessionTitle="My session"
        onExit={vi.fn()}
        onResume={onResume}
      />,
    );
    await wait(100);
    stdin.write('\r'); // Enter （Enter キー = 復帰文字 CR）
    await wait(50);
    expect(onResume).toHaveBeenCalledWith('s1');
  });
});
