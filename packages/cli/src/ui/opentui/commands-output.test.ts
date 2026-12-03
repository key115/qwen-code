/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies commands-output.ts against the ink `addMessage` conversion and
 * the chat-recording helpers in ui/hooks/slashCommandProcessor.ts.
 *
 * 日本語
 * commands-output.ts が、ink 版の `addMessage` による変換および
 * ui/hooks/slashCommandProcessor.ts のチャット記録ヘルパーと同じ結果を返すことを検証する。
 */

// 【補足】このファイルの役割:
// OpenTUI レンダラー用のコマンド出力変換（commands-output.ts）の単体テスト。
// スラッシュコマンドが返した Message（MessageType.INFO など）を、画面に描く履歴アイテム
// （{ type: 'info', text } など）へ正しく変換できるか、そしてチャット記録へ保存する際の
// 除外コマンド一覧・シリアライズ処理が ink 版と一致しているかを確認する。
// 実際の利用元は commands-dispatch.ts の OpenTuiSlashDispatcher。ここが ink 版とずれると、
// 同じコマンドでもレンダラーによって表示や保存内容が変わってしまうため「パリティ（parity: 同等性）」を固定している。
// モックは使わず、純粋関数に入力を渡して戻り値を toEqual（深い等価比較。Java の equals に近い）で比べるだけ。

import { describe, it, expect } from 'vitest';
import { MessageType } from '../types.js';
import {
  commandMessageItem,
  messageToHistoryItem,
  serializeHistoryItemForRecording,
  SLASH_COMMANDS_SKIP_RECORDING,
} from './commands-output.js';

const timestamp = new Date('2026-08-08T08:00:00Z');

// 【補足】messageToHistoryItem が各 MessageType を正しい履歴アイテムへ変換するかを、種類ごとに検証する。
// 変換を誤るとコマンド結果の表示コンポーネントが選ばれず、何も表示されない・別の見た目になるといった不具合になる。
describe('messageToHistoryItem (ink addMessage parity)', () => {
  // 【補足】テキスト系メッセージは content が text に移され、type が小文字の文字列になることを確認。
  it('maps INFO/WARNING/ERROR/USER to text items', () => {
    expect(
      messageToHistoryItem({
        type: MessageType.INFO,
        content: 'hello',
        timestamp,
      }),
    ).toEqual({ type: 'info', text: 'hello' });
    expect(
      messageToHistoryItem({
        type: MessageType.WARNING,
        content: 'careful',
        timestamp,
      }),
    ).toEqual({ type: 'warning', text: 'careful' });
    expect(
      messageToHistoryItem({
        type: MessageType.ERROR,
        content: 'boom',
        timestamp,
      }),
    ).toEqual({ type: 'error', text: 'boom' });
  });

  // 【補足】/about の結果は systemInfo オブジェクトをそのまま運ぶ（テキスト化しない）ことを確認。
  it('maps ABOUT to the system-info item', () => {
    const systemInfo = {
      cliVersion: '0.0.0',
      osPlatform: 'darwin',
      osArch: 'arm64',
      osRelease: '26.0.0',
      nodeVersion: 'v22.0.0',
      npmVersion: '11.0.0',
      sandboxEnv: 'none',
      modelVersion: 'test-model',
      selectedAuthType: 'api-key',
      ideClient: 'none',
      sessionId: 'abc',
      memoryUsage: '1MB',
    };
    expect(
      messageToHistoryItem({
        type: MessageType.ABOUT,
        timestamp,
        systemInfo,
      }),
    ).toEqual({ type: 'about', systemInfo });
  });

  // 【補足】HELP は timestamp を保持し、STATS/QUIT は経過時間 duration だけを保持する（timestamp は落とす）ことを確認。
  it('maps HELP/STATS/QUIT with their display payloads', () => {
    expect(messageToHistoryItem({ type: MessageType.HELP, timestamp })).toEqual(
      { type: 'help', timestamp },
    );
    expect(
      messageToHistoryItem({
        type: MessageType.STATS,
        timestamp,
        duration: '1m 2s',
      }),
    ).toEqual({ type: 'stats', duration: '1m 2s' });
    expect(
      messageToHistoryItem({
        type: MessageType.QUIT,
        timestamp,
        duration: '3s',
      }),
    ).toEqual({ type: 'quit', duration: '3s' });
  });

  // 【補足】モデル/ツール/スキル統計は表示側がセッション状態から値を読むため、payload なしの type だけになることを確認。
  it('maps the stats-family items without payloads', () => {
    expect(
      messageToHistoryItem({ type: MessageType.MODEL_STATS, timestamp }),
    ).toEqual({ type: 'model_stats' });
    expect(
      messageToHistoryItem({ type: MessageType.TOOL_STATS, timestamp }),
    ).toEqual({ type: 'tool_stats' });
    expect(
      messageToHistoryItem({ type: MessageType.SKILL_STATS, timestamp }),
    ).toEqual({ type: 'skill_stats' });
  });

  // 【補足】/compress（会話履歴の圧縮）、/summary、/insight 進捗の各 payload がそのまま引き継がれることを確認。
  // `'completed' as const` は文字列をリテラル型 'completed' として扱わせる TypeScript の構文（string に広がらない）。
  it('maps COMPRESSION, SUMMARY and INSIGHT_PROGRESS payloads', () => {
    const compression = {
      isPending: false,
      originalTokenCount: 100,
      newTokenCount: 40,
      compressionStatus: null,
    };
    expect(
      messageToHistoryItem({
        type: MessageType.COMPRESSION,
        compression,
        timestamp,
      }),
    ).toEqual({ type: 'compression', compression });

    const summary = { isPending: false, stage: 'completed' as const };
    expect(
      messageToHistoryItem({
        type: MessageType.SUMMARY,
        summary,
        timestamp,
      }),
    ).toEqual({ type: 'summary', summary });

    const progress = { stage: 'scanning', progress: 0.5 };
    expect(
      messageToHistoryItem({
        type: MessageType.INSIGHT_PROGRESS,
        progress,
        timestamp,
      }),
    ).toEqual({ type: 'insight_progress', progress });
  });

  // 【補足】ディスパッチャー自身が出す「Operation cancelled.」等の簡易メッセージ用ヘルパーの形を確認。
  it('commandMessageItem builds the plain text shapes', () => {
    expect(commandMessageItem('info', 'Operation cancelled.')).toEqual({
      type: 'info',
      text: 'Operation cancelled.',
    });
  });
});

// 【補足】スラッシュコマンドの結果をチャット記録（セッション保存ファイル）へ書く際のヘルパーを検証する。
describe('chat-recording helpers (slashCommandProcessor parity)', () => {
  // 【補足】記録しないコマンド名の集合が ink 版と完全一致することを固定する。
  // /clear や /resume などセッション自体を切り替える・消すコマンドを記録すると、再開時に履歴が壊れるため除外されている。
  // Set は順序を保証しないので、スプレッド構文 [...set] で配列化してから sort して比較している。
  it('keeps the original skip-recording set', () => {
    expect([...SLASH_COMMANDS_SKIP_RECORDING].sort()).toEqual([
      'branch',
      'btw',
      'clear',
      'delete',
      'exit',
      'history',
      'new',
      'quit',
      'reset',
      'resume',
    ]);
  });

  // 【補足】Date 型は JSON にそのまま保存できないため ISO 文字列へ変換し、それ以外のフィールドは変えないことを確認。
  it('serializes Date timestamps to ISO strings, keeps other fields', () => {
    const item = { type: 'help', timestamp } as const;
    const serialized = serializeHistoryItemForRecording(item);
    expect(serialized).toEqual({
      type: 'help',
      timestamp: timestamp.toISOString(),
    });
    // Items without timestamps pass through untouched.
    // timestamp を持たないアイテムは手を加えずそのまま通す。
    const plain = { type: 'info', text: 'x' } as const;
    expect(serializeHistoryItemForRecording(plain)).toEqual(plain);
  });
});
