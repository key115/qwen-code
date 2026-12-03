import { describe, expect, it } from 'vitest';
import { getWorkflowModeMessages } from './workflow-mode-messages';
import { SIMPLIFIED_ONLY_GLYPHS } from '../test/zh-tw-glyphs';

// 【補足】このファイルの役割: Workflow モード関連の UI 文言テーブル
// （./workflow-mode-messages.ts の getWorkflowModeMessages()）のうち、繁体字中国語（zh-TW）版の検査。
// SIMPLIFIED_ONLY_GLYPHS は「簡体字にしか存在しない字形」の正規表現（../test/zh-tw-glyphs.ts）で、
// zh-TW の文言に簡体字が混ざる（zh-CN からのコピー漏れ）のを機械的に検出する。

describe('workflow mode copy', () => {
  // 【補足】1) zh-TW 指定で実際に zh-TW のテーブルが返ること（代表的な 3 項目で確認）、
  // 2) テーブル内の全文言（入れ子オブジェクトの値も含む）に簡体字が含まれないこと、を検証する。
  // 値は文字列か「文字列を値に持つオブジェクト」のどちらかなので、typeof で分岐して平坦化している。
  it('reads the zh-TW table, and every entry in it is Traditional', () => {
    const tw = getWorkflowModeMessages('zh-TW');
    expect(tw.details).toBe('Workflow 模式詳情');
    expect(tw.short.unbound).toBe('需要先有會話');
    expect(tw.nextTurn).toContain('不會中斷當前輪次');
    for (const value of Object.values(tw)) {
      for (const text of typeof value === 'string'
        ? [value]
        : Object.values(value)) {
        expect(text).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
      }
    }
  });
});
