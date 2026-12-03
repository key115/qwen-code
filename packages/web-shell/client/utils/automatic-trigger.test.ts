import { describe, expect, it } from 'vitest';
import {
  isAutomaticTriggerSource,
  isDetailFreeAutomaticEcho,
} from './automatic-trigger';

// 【補足】このファイルの役割: utils/automatic-trigger.ts の 2 つのガード関数の単体テスト。
// - isAutomaticTriggerSource(): プロンプトの発生源が自動実行（'cron' = スケジュール実行、
//   'loop' = 自律ループ）かどうかを判定する型ガード（戻り値が `source is ...` の関数）。
// - isDetailFreeAutomaticEcho(): 自動実行時にランタイムが入れる定型ラベル（エコー）だけの
//   メッセージかを判定する。true のときは中身のない定型文として UI で詳細表示を省略できる。
// 判定を緩くしすぎると本物の指示が隠れてしまうため、「完全一致のみ」を確認するテストが中心。

// 【補足】ランタイムが自動実行時に送ってくる定型エコー文字列の一覧（正規表現と一致させる必要がある）。
const ECHOES = [
  'Autonomous loop tick',
  'Loop tick — tasks from project loop.md',
  'Loop tick — tasks from home loop.md',
  'Loop tick — loop.md temporarily unavailable',
];

describe('automatic-trigger guards', () => {
  it('accepts both scheduled source names', () => {
    expect(isAutomaticTriggerSource('cron')).toBe(true);
    expect(isAutomaticTriggerSource('loop')).toBe(true);
  });

  it.each([undefined, 'goal_runtime', 'user'])(
    'rejects the non-automatic source %s',
    (source) => {
      expect(isAutomaticTriggerSource(source)).toBe(false);
    },
  );

  it.each(ECHOES)('recognizes only the complete runtime echo %s', (content) => {
    expect(isDetailFreeAutomaticEcho(content)).toBe(true);
  });

  it.each(ECHOES.map((echo) => ` \n${echo}\t`))(
    'recognizes the complete echo with surrounding whitespace %s',
    (content) => {
      expect(isDetailFreeAutomaticEcho(content)).toBe(true);
    },
  );

  // 【補足】定型文の後ろに続きがある・未知の出所・本物の指示文などはエコー扱いにしない（false）。
  // ここで true になると、ユーザーにとって重要な指示内容が UI から隠れてしまう。
  it.each([
    ...ECHOES.map((echo) => `${echo}\nFINAL-MARKER`),
    'Loop tick — tasks from an unknown source',
    'Loop tick — real instruction',
  ])('keeps details for non-echo input', (content) => {
    expect(isDetailFreeAutomaticEcho(content)).toBe(false);
  });
});
