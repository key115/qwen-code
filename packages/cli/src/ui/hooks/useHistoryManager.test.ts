/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
  useHistory,
  UI_COMPACT_CLEARED_MESSAGE,
  UI_COMPACT_CLEARED_IMAGE_MESSAGE,
} from './useHistoryManager.js';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import type {
  HistoryItem,
  HistoryItemWithoutId,
  HistoryItemToolGroup,
} from '../types.js';
import { ToolCallStatus } from '../types.js';
import { SUPERSEDED_FINDINGS_MESSAGE } from '../utils/findings-coalescing.js';

// 【補足】このファイルの役割: useHistoryManager.ts の useHistory（画面に表示する会話履歴 HistoryItem[] を管理する
// 中核フック。呼び出し元は ui/AppContainer.tsx）のテスト。主な検証対象:
//   1. ID 採番: 各項目の ID は Ink の <Static> で React の key に使われるため、重複せず厳密に増加すること
//      （呼び出し側の基準時刻が前後しても、loadHistory / clearItems の後でも）。
//   2. addItem / updateItem / clearItems / loadHistory の基本動作と、連続した同一ユーザーメッセージの重複排除。
//   3. compactOldItems: メモリ逼迫時（useMemoryMonitor.ts から呼ばれる）に、種類ごとに最新 20 件を残して
//      古い思考を削除し、古いツール出力・画像を消去済みメッセージに置き換える処理。
//
// 【補足】コアの createDebugLogger をモックし、debug ログの出力内容を検証できるようにしている。
const { debugLoggerMock } = vi.hoisted(() => ({
  debugLoggerMock: {
    isEnabled: vi.fn().mockReturnValue(true),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@qwen-code/qwen-code-core', () => ({
  createDebugLogger: () => debugLoggerMock,
}));

describe('useHistoryManager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should initialize with an empty history', () => {
    const { result } = renderHook(() => useHistory());
    expect(result.current.history).toEqual([]);
  });

  // 【補足】useHistory(sessionId) の sessionId が変わっても、表示中の履歴の「持ち主」セッション ID は
  // loadHistory(…, id) や clearItems(id) で履歴が実際に差し替えられるまで変わらないこと。
  // 再開処理の途中で、古い履歴が新しいセッションのものとして扱われるのを防ぐ。
  it('keeps the owner of the displayed transcript until it is replaced', () => {
    const { result, rerender } = renderHook(
      (sessionId: string) => useHistory(sessionId),
      { initialProps: 'old' },
    );
    act(() => {
      result.current.loadHistory([{ id: 1, type: 'gemini', text: 'Old' }]);
    });
    rerender('incoming');
    expect(result.current.sessionId).toBe('old');
    expect(result.current.history).toEqual([
      { id: 1, type: 'gemini', text: 'Old' },
    ]);

    act(() => result.current.clearItems());
    expect(result.current.sessionId).toBe('old');
    act(() => {
      result.current.loadHistory(
        [{ id: 1, type: 'gemini', text: 'Resumed' }],
        'resumed',
      );
    });
    expect(result.current.sessionId).toBe('resumed');
    expect(result.current.history).toEqual([
      { id: 1, type: 'gemini', text: 'Resumed' },
    ]);

    act(() => result.current.clearItems('cleared'));
    expect(result.current.sessionId).toBe('cleared');
    expect(result.current.history).toEqual([]);
  });

  it('should add an item to history with a unique ID', () => {
    const { result } = renderHook(() => useHistory());
    const timestamp = Date.now();
    const itemData: HistoryItemWithoutId = {
      type: 'user', // Replaced HistoryItemType.User （旧 HistoryItemType.User から置き換え）
      text: 'Hello',
    };

    act(() => {
      result.current.addItem(itemData, timestamp);
    });

    expect(result.current.history).toHaveLength(1);
    expect(result.current.history[0]).toEqual(
      expect.objectContaining({
        ...itemData,
        id: expect.any(Number),
      }),
    );
    // Basic check that ID incorporates timestamp
    //
    // 日本語
    // ID にタイムスタンプが含まれることを確認します。
    expect(result.current.history[0].id).toBeGreaterThanOrEqual(timestamp);
  });

  it('mints strictly increasing ids when callers pass out-of-order base timestamps', () => {
    const { result } = renderHook(() => useHistory());

    // Notification-turn shape from use-llm-stream.ts: the turn's items reuse
    // the timestamp captured at submitQuery entry, while the notification
    // display item is minted mid-turn from onRequestStarted with a fresh
    // Date.now() base. When the ms gap between the two bases equals the
    // counter delta between the two mints, base + counter repeats and the
    // transcript renders two items under one React key.
    // 日本語
    // use-llm-stream.ts の通知ターンの形: ターン内の項目は submitQuery 開始時に取得したタイムスタンプを使い回すが、
    // 通知の表示項目はターンの途中で onRequestStarted から新しい Date.now() を基準に採番される。
    // 2 つの基準時刻のミリ秒差が、2 回の採番の間に進んだカウンタ値と一致すると「基準 + カウンタ」が重複し、
    // 会話表示で 2 つの項目が同じ React key を持ってしまう。
    // 【補足】そのため実装は「前回の ID + 1」を下限として、ID が常に厳密に増加するようにしている。
    const turnBase = 1_700_000_000_000;
    const ids: number[] = [];
    act(() => {
      // Notification item minted first, 3ms after the turn's base.
      // 通知項目が先に採番される（ターンの基準時刻の 3ms 後）。
      ids.push(
        result.current.addItem(
          { type: 'notification', text: 'background task done' },
          turnBase + 3,
        ),
      );
      // Then the turn's own items, still on the entry timestamp.
      // 続いてターン自身の項目が、開始時のタイムスタンプのまま採番される。
      ids.push(
        result.current.addItem({ type: 'user', text: 'turn' }, turnBase),
      );
      ids.push(
        result.current.addItem({ type: 'gemini', text: 'reply' }, turnBase),
      );
      ids.push(
        result.current.addItem(
          { type: 'gemini_content', text: 'reply continued' },
          turnBase,
        ),
      );
    });

    expect(result.current.history).toHaveLength(4);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
  });

  // 【補足】loadHistory で ID 5001〜5003 の項目を読み込んだ後は、基準時刻 1000 を渡しても
  // 読み込み済みの最大 ID より大きい ID が採番されること。
  it('keeps minting ids above the loaded range after loadHistory', () => {
    const { result } = renderHook(() => useHistory());
    const loaded = [
      { id: 5001, type: 'user', text: 'restored' },
      { id: 5003, type: 'gemini', text: 'restored reply' },
    ] as HistoryItem[];

    let minted = 0;
    act(() => {
      result.current.loadHistory(loaded);
    });
    act(() => {
      minted = result.current.addItem({ type: 'user', text: 'fresh' }, 1000);
    });

    expect(minted).toBeGreaterThan(5003);
  });

  it('resets the id floor in clearItems so post-clear ids restart from the base', () => {
    const { result } = renderHook(() => useHistory());
    act(() => {
      result.current.addItem({ type: 'user', text: 'a' }, 5000);
      result.current.addItem({ type: 'user', text: 'b' }, 9000);
    });
    act(() => {
      result.current.clearItems();
    });

    let minted = 0;
    act(() => {
      minted = result.current.addItem({ type: 'user', text: 'c' }, 1000);
    });

    // With a stale floor this would mint 9003 (lastId + 1); after the reset
    // the id is base + counter again.
    // 日本語
    // 下限（floor）が古いまま残っていると 9003（lastId + 1）が採番されてしまう。リセット後は再び「基準 + カウンタ」になる。
    expect(minted).toBe(1001);
  });

  it('replaces earlier findings displays when a new report_findings group commits', () => {
    // A delivered findings list REPLACES the session's earlier one: the
    // previous group's display collapses to the marker at commit time, so
    // every re-render surface shows only the latest list.
    // 日本語
    // 届いた指摘リスト（findings list）はセッション内の以前のものを「置き換える」: 前のグループの表示は
    // 追加（commit）の時点でマーカー文言に畳まれるので、どの再描画箇所でも最新のリストだけが表示される。
    // 【補足】report_findings はコードレビュー結果を構造化して報告するツール。古い指摘が並ぶと混乱するため、最新だけを残す。
    const { result } = renderHook(() => useHistory());
    const findingsGroup = (id: string, outcome?: 'fixed') => ({
      type: 'tool_group' as const,
      tools: [
        {
          callId: id,
          name: 'ReportFindings',
          description: 'Report 1 finding',
          status: ToolCallStatus.Success,
          confirmationDetails: undefined,
          resultDisplay: {
            type: 'findings_list' as const,
            findings: [
              {
                id: 'R1-1',
                severity: 'Critical' as const,
                file: 'src/foo.ts',
                summary: 's',
                shortSummary: 's',
                failureScenario: 'f',
                ...(outcome ? { outcome } : {}),
              },
            ],
          },
        },
      ],
    });

    act(() => {
      result.current.addItem(findingsGroup('call-1'), Date.now());
    });
    act(() => {
      result.current.addItem(findingsGroup('call-2', 'fixed'), Date.now());
    });

    expect(result.current.history).toHaveLength(2);
    const [first, second] = result.current.history as HistoryItemToolGroup[];
    expect(first.tools[0].resultDisplay).toBe(SUPERSEDED_FINDINGS_MESSAGE);
    const latest = second.tools[0].resultDisplay as {
      type: string;
      findings: Array<{ outcome?: string }>;
    };
    expect(latest.type).toBe('findings_list');
    expect(latest.findings[0].outcome).toBe('fixed');
  });

  it('should generate unique IDs for items added with the same base timestamp', () => {
    const { result } = renderHook(() => useHistory());
    const timestamp = Date.now();
    const itemData1: HistoryItemWithoutId = {
      type: 'user', // Replaced HistoryItemType.User （旧 HistoryItemType.User から置き換え）
      text: 'First',
    };
    const itemData2: HistoryItemWithoutId = {
      type: 'gemini', // Replaced HistoryItemType.Gemini （旧 HistoryItemType.Gemini から置き換え）
      text: 'Second',
    };

    let id1!: number;
    let id2!: number;

    act(() => {
      id1 = result.current.addItem(itemData1, timestamp);
      id2 = result.current.addItem(itemData2, timestamp);
    });

    expect(result.current.history).toHaveLength(2);
    expect(id1).not.toEqual(id2);
    expect(result.current.history[0].id).toEqual(id1);
    expect(result.current.history[1].id).toEqual(id2);
    // IDs should be sequential based on the counter
    //
    // 日本語
    // カウンターに従って連番の ID が割り当てられるはずです。
    expect(id2).toBeGreaterThan(id1);
  });

  it('should update an existing history item', () => {
    const { result } = renderHook(() => useHistory());
    const timestamp = Date.now();
    const initialItem: HistoryItemWithoutId = {
      type: 'gemini', // Replaced HistoryItemType.Gemini （旧 HistoryItemType.Gemini から置き換え）
      text: 'Initial content',
    };
    let itemId!: number;

    act(() => {
      itemId = result.current.addItem(initialItem, timestamp);
    });

    const updatedText = 'Updated content';
    act(() => {
      result.current.updateItem(itemId, { text: updatedText });
    });

    expect(result.current.history).toHaveLength(1);
    expect(result.current.history[0]).toEqual({
      ...initialItem,
      id: itemId,
      text: updatedText,
    });
  });

  // 【補足】存在しない ID の更新は無視され、配列の参照も変わらない（不要な再描画をしない）こと、
  // そしてその旨が debug ログに出ることを確認する。
  it('should not change history if updateHistoryItem is called with a nonexistent ID', () => {
    const { result } = renderHook(() => useHistory());
    const timestamp = Date.now();
    const itemData: HistoryItemWithoutId = {
      type: 'user', // Replaced HistoryItemType.User （旧 HistoryItemType.User から置き換え）
      text: 'Hello',
    };

    act(() => {
      result.current.addItem(itemData, timestamp);
    });

    const originalHistory = [...result.current.history]; // Clone before update attempt （更新を試みる前に複製しておく）
    const originalHistoryRef = result.current.history;

    act(() => {
      result.current.updateItem(99999, { text: 'Should not apply' }); // Nonexistent ID （存在しない ID）
    });

    expect(result.current.history).toEqual(originalHistory);
    expect(result.current.history).toBe(originalHistoryRef);
    expect(debugLoggerMock.debug).toHaveBeenCalledWith(
      'Skipped history update; item 99999 was not found.',
    );
  });

  it('should clear the history', () => {
    const { result } = renderHook(() => useHistory());
    const timestamp = Date.now();
    const itemData1: HistoryItemWithoutId = {
      type: 'user', // Replaced HistoryItemType.User （旧 HistoryItemType.User から置き換え）
      text: 'First',
    };
    const itemData2: HistoryItemWithoutId = {
      type: 'gemini', // Replaced HistoryItemType.Gemini （旧 HistoryItemType.Gemini から置き換え）
      text: 'Second',
    };

    act(() => {
      result.current.addItem(itemData1, timestamp);
      result.current.addItem(itemData2, timestamp);
    });

    expect(result.current.history).toHaveLength(2);

    act(() => {
      result.current.clearItems();
    });

    expect(result.current.history).toEqual([]);
  });

  // 【補足】同じテキストのユーザーメッセージが連続した場合は 2 件目を追加しない（二重送信などで重複表示しないため）。
  it('should not add consecutive duplicate user messages', () => {
    const { result } = renderHook(() => useHistory());
    const timestamp = Date.now();
    const itemData1: HistoryItemWithoutId = {
      type: 'user', // Replaced HistoryItemType.User （旧 HistoryItemType.User から置き換え）
      text: 'Duplicate message',
    };
    const itemData2: HistoryItemWithoutId = {
      type: 'user', // Replaced HistoryItemType.User （旧 HistoryItemType.User から置き換え）
      text: 'Duplicate message',
    };
    const itemData3: HistoryItemWithoutId = {
      type: 'gemini', // Replaced HistoryItemType.Gemini （旧 HistoryItemType.Gemini から置き換え）
      text: 'Gemini response',
    };
    const itemData4: HistoryItemWithoutId = {
      type: 'user', // Replaced HistoryItemType.User （旧 HistoryItemType.User から置き換え）
      text: 'Another user message',
    };

    act(() => {
      result.current.addItem(itemData1, timestamp);
      result.current.addItem(itemData2, timestamp + 1); // Same text, different timestamp （同じテキスト、異なるタイムスタンプ）
      result.current.addItem(itemData3, timestamp + 2);
      result.current.addItem(itemData4, timestamp + 3);
    });

    expect(result.current.history).toHaveLength(3);
    expect(result.current.history[0].text).toBe('Duplicate message');
    expect(result.current.history[1].text).toBe('Gemini response');
    expect(result.current.history[2].text).toBe('Another user message');
  });

  // 【補足】長い貼り付けは画面上 '[Pasted Content 1200 chars]' のようなプレースホルダーで表示され、
  // 実際の本文は recallText（↑キーで呼び出す時の本文）に入る。表示テキストが同じでも本文が違えば別メッセージとして残し、
  // 本文まで同じ場合だけ重複として除外すること。
  it('keeps distinct paste bodies behind identical consecutive placeholders', () => {
    const { result } = renderHook(() => useHistory());
    const placeholder = '[Pasted Content 1200 chars]';
    const first = 'PASTE_ALPHA '.padEnd(1200, 'a');
    const second = 'PASTE_BETA '.padEnd(1200, 'b');
    act(() => {
      for (const recallText of [first, second, second]) {
        result.current.addItem(
          { type: 'user', text: placeholder, recallText },
          Date.now(),
        );
      }
    });
    expect(result.current.history).toHaveLength(2);
    expect(result.current.history).toEqual([
      expect.objectContaining({ text: placeholder, recallText: first }),
      expect.objectContaining({ text: placeholder, recallText: second }),
    ]);
  });

  it('should add duplicate user messages if they are not consecutive', () => {
    const { result } = renderHook(() => useHistory());
    const timestamp = Date.now();
    const itemData1: HistoryItemWithoutId = {
      type: 'user', // Replaced HistoryItemType.User （旧 HistoryItemType.User から置き換え）
      text: 'Message 1',
    };
    const itemData2: HistoryItemWithoutId = {
      type: 'gemini', // Replaced HistoryItemType.Gemini （旧 HistoryItemType.Gemini から置き換え）
      text: 'Gemini response',
    };
    const itemData3: HistoryItemWithoutId = {
      type: 'user', // Replaced HistoryItemType.User （旧 HistoryItemType.User から置き換え）
      text: 'Message 1', // Duplicate text, but not consecutive（間に別の項目を挟んで同じテキストを追加します。）
    };

    act(() => {
      result.current.addItem(itemData1, timestamp);
      result.current.addItem(itemData2, timestamp + 1);
      result.current.addItem(itemData3, timestamp + 2);
    });

    expect(result.current.history).toHaveLength(3);
    expect(result.current.history[0].text).toBe('Message 1');
    expect(result.current.history[1].text).toBe('Gemini response');
    expect(result.current.history[2].text).toBe('Message 1');
  });

  // 【補足】メモリ節約のための履歴圧縮。種類ごとに最新 20 件（UI_COMPACT_KEEP_RECENT）は手を付けず、それより古いものについて:
  //   - 思考（gemini_thought / gemini_thought_content）は項目ごと削除
  //   - tool_group はツール出力（resultDisplay、detailedDisplay、画像、ファイル差分など）を消去済みメッセージに置き換え
  //   - アシスタントの画像は消去済み画像メッセージに置き換え
  // 何も変わらない場合は配列の参照を変えない（冪等性）ことも検証する。
  describe('compactOldItems', () => {
    // 【補足】思考項目を count 件、それぞれ別の act() で 1 件ずつ追加するヘルパー。

    function addThoughts(
      result: { current: UseHistoryManagerReturn },
      count: number,
      baseTimestamp: number,
    ) {
      for (let i = 0; i < count; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'gemini_thought_content',
              text: `thought-${i}`,
            } as HistoryItemWithoutId,
            baseTimestamp + i,
          );
        });
      }
    }

    it('should keep the most recent 20 thought items and drop older ones', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      addThoughts(result, 30, ts);

      expect(result.current.history).toHaveLength(30);

      act(() => {
        result.current.compactOldItems();
      });

      expect(result.current.history).toHaveLength(20);
      // The kept items should be the NEWEST (thought-10 through thought-29)
      // 残るのは最新の項目（thought-10 〜 thought-29）のはず。
      expect(result.current.history[0]).toEqual(
        expect.objectContaining({ text: 'thought-10' }),
      );
      expect(result.current.history[19]).toEqual(
        expect.objectContaining({ text: 'thought-29' }),
      );
    });

    it('should not remove thoughts when total <= 20', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      addThoughts(result, 15, ts);
      expect(result.current.history).toHaveLength(15);

      act(() => {
        result.current.compactOldItems();
      });

      expect(result.current.history).toHaveLength(15);
    });

    it('should clear string resultDisplay on old tool_group items', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Add 25 tool_groups so the first ones fall outside keep-recent-20
      // tool_group を 25 件追加し、最初の数件が「最新 20 件は保持」の範囲外になるようにする。
      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'read_file',
                  description: '',
                  resultDisplay: 'some file content here',
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      // First 5 (oldest) should be compacted
      // 最初の 5 件（最も古いもの）は圧縮されるはず。
      const tool = (
        result.current.history[0] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(tool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      // Last 20 (newest) should be untouched
      // 最後の 20 件（最新のもの）はそのままのはず。
      const recentTool = (
        result.current.history[24] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(recentTool.resultDisplay).toBe('some file content here');
    });

    it('should also clear detailedDisplay when clearing an old tool result (Ctrl+O privacy)', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Add 25 collapsible tool_groups carrying the raw functionResponse text
      // in `detailedDisplay` (the Ctrl+O full-detail source). The first ones
      // fall outside keep-recent-20 and must be compacted.
      // 日本語
      // 生の functionResponse テキストを `detailedDisplay`（Ctrl+O の詳細表示の元データ）に持つ、折りたたみ可能な
      // tool_group を 25 件追加する。最初の数件は「最新 20 件は保持」の範囲外なので、圧縮されなければならない。
      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'read_file',
                  description: '',
                  resultDisplay: 'some file content here',
                  detailedDisplay: 'full secret file content here',
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      // Oldest compacted tool: both resultDisplay AND detailedDisplay cleared,
      // so reopening Ctrl+O cannot re-surface the cleared output.
      // 日本語
      // 圧縮された最古のツール: resultDisplay と detailedDisplay の両方が消去されているので、
      // Ctrl+O を開き直しても消した出力が再表示されることはない。
      // 【補足】メモリ節約だけでなく、画面から消したはずのファイル内容等が詳細表示から見えてしまうのを防ぐ（プライバシー）目的もある。
      const tool = (
        result.current.history[0] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(tool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      expect(tool.detailedDisplay).toBeUndefined();
      // Newest tool untouched: still has both fields.
      // 最新のツールはそのまま: 両方のフィールドを保持している。
      const recentTool = (
        result.current.history[24] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(recentTool.resultDisplay).toBe('some file content here');
      expect(recentTool.detailedDisplay).toBe('full secret file content here');
    });

    it('also drops the carried superseded findings display when compacting (Ctrl+O privacy)', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();
      const findingsGroup = (callId: string) => ({
        type: 'tool_group' as const,
        tools: [
          {
            callId,
            name: 'report_findings',
            description: 'Report findings',
            status: ToolCallStatus.Success,
            confirmationDetails: undefined,
            resultDisplay: {
              type: 'findings_list' as const,
              findings: [
                {
                  id: 'R1-1',
                  severity: 'Critical' as const,
                  file: 'src/foo.ts',
                  summary: 's',
                  shortSummary: 's',
                  failureScenario: 'f',
                },
              ],
            },
          },
        ],
      });

      act(() => {
        result.current.addItem(findingsGroup('call-1'), ts);
      });
      act(() => {
        result.current.addItem(findingsGroup('call-2'), ts + 1);
      });
      // The second report superseded the first; the first tool now carries
      // the marker plus the original display for rewind recovery.
      // 日本語
      // 2 回目の報告が 1 回目を置き換えた。1 回目のツールは現在、マーカー文言と、
      // 巻き戻し（rewind）時に復元するための元の表示（supersededFindingsDisplay）を持っている。
      const superseded = (
        result.current.history[0] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(superseded.resultDisplay).toBe(SUPERSEDED_FINDINGS_MESSAGE);
      expect(superseded.supersededFindingsDisplay).toBeDefined();

      for (let i = 0; i < 24; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: `plain-${i}`,
                  name: 'read_file',
                  description: '',
                  resultDisplay: `content-${i}`,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + 2 + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      const compacted = (
        result.current.history[0] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(compacted.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      expect(compacted.supersededFindingsDisplay).toBeUndefined();
    });

    it('clears image payloads from old tool results', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'screenshot',
                  description: '',
                  resultDisplay: undefined,
                  images: [{ data: 'aW1hZ2U=', mimeType: 'image/png' }],
                  omittedImageCount: 2,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      const oldestTool = (
        result.current.history[0] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(oldestTool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      expect(oldestTool.images).toBeUndefined();
      expect(oldestTool.omittedImageCount).toBeUndefined();

      const recentTool = (
        result.current.history[24] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(recentTool.images).toHaveLength(1);
      expect(recentTool.omittedImageCount).toBe(2);
    });

    it('clears old assistant image payloads while keeping recent images', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: i === 0 ? 'gemini' : 'gemini_content',
              text: i === 0 ? 'Generated chart' : '',
              images: [{ data: `aW1hZ2Ut${i}`, mimeType: 'image/png' }],
              omittedImageCount: 2,
            },
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      const oldestItem = result.current.history[0];
      expect(oldestItem).toMatchObject({
        type: 'gemini',
        text: `Generated chart\n\n${UI_COMPACT_CLEARED_IMAGE_MESSAGE}`,
      });
      expect(
        oldestItem.type === 'gemini' ? oldestItem.images : undefined,
      ).toBeUndefined();
      expect(
        oldestItem.type === 'gemini' ? oldestItem.omittedImageCount : undefined,
      ).toBeUndefined();

      const recentItem = result.current.history[24];
      expect(
        recentItem.type === 'gemini_content' ? recentItem.images : undefined,
      ).toHaveLength(1);
      expect(
        recentItem.type === 'gemini_content'
          ? recentItem.omittedImageCount
          : undefined,
      ).toBe(2);
    });

    it('compacts old assistant image overflow markers without payloads', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'gemini_content',
              text: '',
              omittedImageCount: 2,
            },
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      const oldestItem = result.current.history[0];
      expect(oldestItem).toMatchObject({
        type: 'gemini_content',
        text: UI_COMPACT_CLEARED_IMAGE_MESSAGE,
      });
      expect(
        oldestItem.type === 'gemini_content'
          ? oldestItem.omittedImageCount
          : undefined,
      ).toBeUndefined();

      const recentItem = result.current.history[24];
      expect(
        recentItem.type === 'gemini_content'
          ? recentItem.omittedImageCount
          : undefined,
      ).toBe(2);
    });

    it('clears a tool that carries detailedDisplay but no resultDisplay (defensive)', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Degenerate shape: detailedDisplay set with resultDisplay null. Both the
      // compaction trigger AND the clear must cover it so the raw transcript
      // detail can't survive compaction, even though the live/resume paths
      // don't currently produce this shape.
      // 日本語
      // 異常な形: resultDisplay が null なのに detailedDisplay だけが設定されている。現在の通常経路（ライブ表示・セッション再開）では
      // この形は生成されないが、生の会話詳細が圧縮後に残らないよう、圧縮の発動条件と消去処理の両方がこのケースを扱わなければならない。
      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'read_file',
                  description: '',
                  resultDisplay: undefined,
                  detailedDisplay: 'full secret file content here',
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      const tool = (
        result.current.history[0] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(tool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      expect(tool.detailedDisplay).toBeUndefined();
    });

    it('should blank fileDiff object on old tool_group items', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Add 25 tool_groups so the first ones fall outside keep-recent-20
      // tool_group を 25 件追加し、最初の数件が「最新 20 件は保持」の範囲外になるようにする。
      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'edit',
                  description: '',
                  resultDisplay: {
                    fileDiff: '--- a/foo\n+++ b/foo\n@@ -1 +1 @@',
                    originalContent: 'old',
                    newContent: 'new',
                  },
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      // First (oldest) should be replaced with cleared message
      // 最初（最も古いもの）は消去済みメッセージに置き換えられるはず。
      const tool = (
        result.current.history[0] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(tool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
    });

    // 【補足】空の履歴では何もせず、同じ配列参照を返すこと（React の再描画を発生させない）。
    it('should return same reference for empty history', () => {
      const { result } = renderHook(() => useHistory());

      const before = result.current.history;
      act(() => {
        result.current.compactOldItems();
      });
      const after = result.current.history;

      expect(after).toBe(before);
    });

    it('should keep the most recent 20 tool_group items un-compacted', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Add 30 tool_groups with string resultDisplay
      // 文字列の resultDisplay を持つ tool_group を 30 件追加する。
      for (let i = 0; i < 30; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'read_file',
                  description: '',
                  resultDisplay: `content-${i}`,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      // First 10 (oldest) should be compacted
      // 最初の 10 件（最も古いもの）は圧縮されるはず。
      for (let i = 0; i < 10; i++) {
        const tool = (
          result.current.history[i] as unknown as HistoryItemToolGroup
        ).tools[0];
        expect(tool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      }
      // Last 20 (newest) should be untouched
      // 最後の 20 件（最新のもの）はそのままのはず。
      for (let i = 10; i < 30; i++) {
        const tool = (
          result.current.history[i] as unknown as HistoryItemToolGroup
        ).tools[0];
        expect(tool.resultDisplay).toBe(`content-${i}`);
      }
    });

    it('should handle mixed-type history (interleaved thoughts + tool_groups)', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Add interleaved thoughts and tool_groups
      // 思考（thought）と tool_group を交互に追加する。
      for (let i = 0; i < 30; i++) {
        act(() => {
          // Add thought
          // 思考を追加する。
          result.current.addItem(
            {
              type: 'gemini_thought_content',
              text: `thought-${i}`,
            } as HistoryItemWithoutId,
            ts + i * 2,
          );
          // Add tool_group
          // tool_group を追加する。
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'read_file',
                  description: '',
                  resultDisplay: `content-${i}`,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i * 2 + 1,
          );
        });
      }

      expect(result.current.history).toHaveLength(60);

      act(() => {
        result.current.compactOldItems();
      });

      // compactOldItems keeps most recent 20 of each type
      // With 30 thoughts: removes 10 oldest
      // With 30 tool_groups: compacts 10 oldest (replaces resultDisplay)
      // 日本語
      // compactOldItems は種類ごとに最新 20 件を保持する。
      // 思考 30 件の場合: 古い 10 件を削除する。
      // tool_group 30 件の場合: 古い 10 件を圧縮する（項目は残し resultDisplay を置き換える）。
      const remainingThoughts = result.current.history.filter(
        (item) =>
          item.type === 'gemini_thought' ||
          item.type === 'gemini_thought_content',
      );
      const remainingToolGroups = result.current.history.filter(
        (item) => item.type === 'tool_group',
      );

      // 10 thoughts removed, 20 kept
      // 思考は 10 件削除され、20 件が残る。
      expect(remainingThoughts).toHaveLength(20);
      // All 30 tool_groups kept (but 10 have resultDisplay replaced)
      // tool_group は 30 件すべて残る（ただし 10 件は resultDisplay が置き換えられている）。
      expect(remainingToolGroups).toHaveLength(30);

      // The kept thoughts should be the newest ones
      // 残った思考は最新のもののはず。
      expect(remainingThoughts[0]).toEqual(
        expect.objectContaining({ text: 'thought-10' }),
      );

      // First 10 tool_groups should have resultDisplay compacted
      // 最初の 10 件の tool_group は resultDisplay が圧縮されているはず。
      for (let i = 0; i < 10; i++) {
        const tool = (remainingToolGroups[i] as unknown as HistoryItemToolGroup)
          .tools[0];
        expect(tool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      }

      // Last 20 tool_groups should be untouched
      // 最後の 20 件の tool_group はそのままのはず。
      for (let i = 10; i < 30; i++) {
        const tool = (remainingToolGroups[i] as unknown as HistoryItemToolGroup)
          .tools[0];
        expect(tool.resultDisplay).toBe(`content-${i}`);
      }
    });

    it('should compact gemini_thought type (not just gemini_thought_content)', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Add 30 gemini_thought items
      // gemini_thought 項目を 30 件追加する。
      for (let i = 0; i < 30; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'gemini_thought',
              text: `thought-${i}`,
            } as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      expect(result.current.history).toHaveLength(30);

      act(() => {
        result.current.compactOldItems();
      });

      // Should keep only 20
      // 20 件だけが残るはず。
      expect(result.current.history).toHaveLength(20);
      expect(result.current.history[0]).toEqual(
        expect.objectContaining({ text: 'thought-10' }),
      );
    });

    it('should compact non-string resultDisplay types (TodoResultDisplay, AnsiOutputDisplay)', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Add tool_groups with various resultDisplay types
      // さまざまな型の resultDisplay を持つ tool_group を追加する。
      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'tool',
                  description: '',
                  resultDisplay:
                    i % 3 === 0
                      ? { type: 'todo', items: ['item1'] } // TodoResultDisplay （TODO リスト表示）
                      : i % 3 === 1
                        ? { ansiOutput: '\x1b[31mred\x1b[0m' } // AnsiOutputDisplay （ANSI 色付き出力の表示）
                        : { type: 'task_execution', result: 'data' }, // AgentResultDisplay （サブエージェント実行結果の表示）
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      // First 5 (oldest) should be compacted
      // 最初の 5 件（最も古いもの）は圧縮されるはず。
      for (let i = 0; i < 5; i++) {
        const tool = (
          result.current.history[i] as unknown as HistoryItemToolGroup
        ).tools[0];
        expect(tool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      }

      // Last 20 (newest) should be untouched
      // 最後の 20 件（最新のもの）はそのままのはず。
      for (let i = 5; i < 25; i++) {
        const tool = (
          result.current.history[i] as unknown as HistoryItemToolGroup
        ).tools[0];
        expect(tool.resultDisplay).not.toBe(UI_COMPACT_CLEARED_MESSAGE);
      }
    });

    it('should not compact tool_groups with null resultDisplay', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Add 25 tool_groups with null resultDisplay
      // resultDisplay が null の tool_group を 25 件追加する。
      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'tool',
                  description: '',
                  resultDisplay: null,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      const before = result.current.history;

      act(() => {
        result.current.compactOldItems();
      });

      // Should not compact since all resultDisplay are null
      // resultDisplay がすべて null なので圧縮されないはず。
      expect(result.current.history).toBe(before);
    });

    // 【補足】リトライや通知のような種類は件数に関係なく圧縮対象外であること。
    it('should not compact non-compactable types (Retry, Notification)', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Add various non-compactable types
      // 圧縮対象外のさまざまな種類の項目を追加する。
      const nonCompactableTypes = ['retry', 'notification', 'user', 'gemini'];

      for (let i = 0; i < 30; i++) {
        act(() => {
          result.current.addItem(
            {
              type: nonCompactableTypes[
                i % nonCompactableTypes.length
              ] as HistoryItemWithoutId['type'],
              text: `item-${i}`,
            } as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      const before = result.current.history;

      act(() => {
        result.current.compactOldItems();
      });

      // Should not compact non-compactable types
      // 圧縮対象外の種類は圧縮されないはず。
      expect(result.current.history).toBe(before);
    });

    it('should not re-compact already-compacted tool groups (idempotent)', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // 15 already-compacted + 15 fresh tool_groups = 30 total
      // 圧縮済み 15 件 + 未圧縮 15 件 = 計 30 件の tool_group。
      for (let i = 0; i < 15; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'read_file',
                  description: '',
                  resultDisplay: UI_COMPACT_CLEARED_MESSAGE,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }
      for (let i = 15; i < 30; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'read_file',
                  description: '',
                  resultDisplay: `content-${i}`,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      // totalToolGroupsWithOutput = 15 (only fresh ones), toolGroupsToCompact = 0
      // → no additional compaction, all 30 items kept
      // 日本語
      // 出力を持つ tool_group の総数 totalToolGroupsWithOutput = 15（未圧縮のものだけ数える）、圧縮対象 toolGroupsToCompact = 0
      // → 追加の圧縮は行われず、30 件すべてが残る。
      expect(result.current.history).toHaveLength(30);

      // Already-compacted items should still be the cleared message
      // 圧縮済みの項目は消去済みメッセージのままのはず。
      for (let i = 0; i < 15; i++) {
        const tool = (
          result.current.history[i] as unknown as HistoryItemToolGroup
        ).tools[0];
        expect(tool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      }

      // Fresh items should remain untouched
      // 未圧縮の項目はそのままのはず。
      for (let i = 15; i < 30; i++) {
        const tool = (
          result.current.history[i] as unknown as HistoryItemToolGroup
        ).tools[0];
        expect(tool.resultDisplay).toBe(`content-${i}`);
      }

      // Second call should be a no-op (same reference)
      // 2 回目の呼び出しは何もしない（配列が同じ参照のまま）はず。
      // 【補足】参照が変わらなければ React は再描画しないので、不要な再描画（Ink の全画面書き直し）を避けられる。
      const before = result.current.history;
      act(() => {
        result.current.compactOldItems();
      });
      expect(result.current.history).toBe(before);
    });

    it('should handle all tool groups already compacted', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      for (let i = 0; i < 30; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'read_file',
                  description: '',
                  resultDisplay: UI_COMPACT_CLEARED_MESSAGE,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      const before = result.current.history;

      act(() => {
        result.current.compactOldItems();
      });

      // totalToolGroupsWithOutput = 0, nothing to compact
      // 出力を持つ tool_group の総数 = 0 なので、圧縮するものはない。
      expect(result.current.history).toBe(before);
    });

    it('should handle tool group with mixed output (some tools real, some cleared)', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // 25 tool_groups, each with 2 tools: one with output, one cleared
      // tool_group 25 件。それぞれツールを 2 つ持ち、1 つは出力あり、もう 1 つは消去済み。
      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: `${i}-a`,
                  name: 'read_file',
                  description: '',
                  resultDisplay: `content-${i}`,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
                {
                  callId: `${i}-b`,
                  name: 'edit',
                  description: '',
                  resultDisplay: UI_COMPACT_CLEARED_MESSAGE,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      // totalToolGroupsWithOutput = 25 (hasOldOutput is true because tool[0] has real output)
      // toolGroupsToCompact = max(0, 25 - 20) = 5
      // First 5 should be compacted: both tools get resultDisplay replaced
      // 日本語
      // 出力を持つ tool_group の総数 = 25（tool[0] が実際の出力を持つので hasOldOutput は true）
      // 圧縮対象 = max(0, 25 - 20) = 5
      // 最初の 5 件は圧縮されるはず: 両方のツールの resultDisplay が置き換えられる。
      for (let i = 0; i < 5; i++) {
        const tools = (
          result.current.history[i] as unknown as HistoryItemToolGroup
        ).tools;
        expect(tools[0].resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
        expect(tools[1].resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      }

      // Last 20 should be untouched
      // 最後の 20 件はそのままのはず。
      for (let i = 5; i < 25; i++) {
        const tools = (
          result.current.history[i] as unknown as HistoryItemToolGroup
        ).tools;
        expect(tools[0].resultDisplay).toBe(`content-${i}`);
        expect(tools[1].resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      }
    });
  });

  // 【補足】セッション再開（--resume）で履歴を読み込んだ直後に追加される項目の ID が、
  // 復元済み項目の ID と衝突しないことを検証する。
  describe('loadHistory message-ID reconciliation', () => {
    it('keeps addItem IDs out of the restored ID window', () => {
      // buildResumedHistoryItems stamps restored items with Date.now() + i
      // (i = 1..N) at load time. On --resume the scheduled-tasks startup
      // banner is the first unconditional addItem(Date.now()) after the
      // restore, so without reconciliation its ID (Date.now() + ++counter,
      // counter never advanced by loadHistory) lands inside the restored
      // range whenever the banner renders within N-1 ms — two <Static>
      // children then share one React key.
      // 日本語
      // buildResumedHistoryItems は読み込み時に、復元した項目へ Date.now() + i（i = 1..N）の ID を付ける。
      // --resume 時には、復元後に最初に無条件で addItem(Date.now()) するのはスケジュール済みタスクの起動バナーである。
      // 調整（reconciliation）がないと、そのバナーの ID（Date.now() + ++counter。loadHistory はカウンタを進めない）は、
      // バナーが N-1 ms 以内に描画された場合に復元済み ID の範囲内に入ってしまい、
      // 2 つの <Static> の子要素が同じ React key を共有してしまう。
      const { result } = renderHook(() => useHistory());
      const restoreBase = Date.now();
      const restoredCount = 50;
      const restoredItems: HistoryItem[] = Array.from(
        { length: restoredCount },
        (_, i) => ({
          type: 'user' as const,
          text: `restored-${i}`,
          id: restoreBase + i + 1,
        }),
      );

      act(() => {
        result.current.loadHistory(restoredItems);
      });

      let bannerId = -1;
      act(() => {
        bannerId = result.current.addItem(
          { type: 'warning', text: '1 active scheduled task.' },
          Date.now(),
        );
      });

      // The banner ID must clear the whole restored window, not just the
      // current timestamp, so no restored item shares its React key.
      // 日本語
      // バナーの ID は現在時刻だけでなく復元済み ID の範囲全体を上回らなければならない。そうすればどの復元項目とも React key が重ならない。
      expect(bannerId).toBeGreaterThan(restoreBase + restoredCount);
      expect(restoredItems.some((item) => item.id === bannerId)).toBe(false);
    });
  });
});
