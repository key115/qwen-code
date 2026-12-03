// 【補足】このファイルの役割: buildCompactDirective()（./compact-utils.ts）の単体テスト。
// buildCompactDirective() は、会話を要約させるときに LLM へ渡す圧縮指示文（directive）を作る。
// 選ばれた圧縮用モデルが Qwen 系（key か表示名で判定）なら <summary> ブロックだけを出力させ、
// それ以外のモデルでは <analysis>（思考過程）→ <summary> の順で出力させる標準の指示を使う
// （AGENTS.md「Fork compaction」参照）。ここではモデルごとの切り替えと、
// それ以外の指示内容（セキュリティ関連指示の保持、承認済みプランのパス、ツール禁止）が
// 両方の指示文で同じであることを検証する。
import { describe, expect, it } from 'vitest';
import { buildCompactDirective } from './compact-utils.js';
import type { Config } from '../config/config.js';

// 【補足】承認済みプランファイルのパスだけを返す最小の Config スタブと、判定用のモデル例。
const config = { getApprovedPlanPath: () => '/plan.md' } as Config;
const qwen = { key: 'qwen4-max', displayName: 'Qwen4-Max' };
const nonQwen = { key: 'dfmodel', displayName: 'DeepSeek' };

describe('compact directive by selected model', () => {
  // 【補足】Qwen 系とみなされるモデルキーの例（バージョン違い・カスタムプレフィックス付き・
  // 社内別名 qmodel_*/qfmodel）で、<summary> だけを求める指示になること。
  it.each([
    'qwen3.8-max',
    'qwen3.8-max-0902',
    'qwen4-max',
    'qwen4.0-max-preview',
    'custom/qwen3.8-flash',
    'qmodel_38max',
    'qmodel_latest',
    'qmodel_latest_preview',
    'qfmodel',
  ])('requests only a summary for %s', (key) => {
    const directive = buildCompactDirective(config, undefined, {
      key,
      displayName: key,
    });
    expect(directive).toContain('Output only the <summary> block.');
    expect(directive).not.toContain('<analysis>');
  });

  // 【補足】キーから判別できなくても、表示名が Qwen なら Qwen 用の指示になること。
  it('recognizes a Qwen display name behind an opaque custom key', () => {
    expect(
      buildCompactDirective(config, undefined, {
        key: 'custom/model-123',
        displayName: 'Qwen4-Max',
      }),
    ).toContain('Output only the <summary> block.');
  });

  // 【補足】Qwen 用の指示文は、標準の指示文から <analysis> 関連の部分を取り除いただけで、
  // 「Your summary should include」以降の内容が完全に一致すること（文字列置換で比較）。
  // 追加指示（'Keep task IDs.'）やプランのパス、ツール呼び出し禁止の注意も残ることを確認する。
  it('keeps the summary instructions, approved plan, and no-tools reminder', () => {
    const directive = buildCompactDirective(config, 'Keep task IDs.', qwen);
    const standard = buildCompactDirective(config, 'Keep task IDs.', nonQwen);
    expect(directive).toContain('Do not output an analysis block');
    expect(directive).toContain(
      'Preserve any security-relevant instructions or constraints verbatim',
    );
    expect(directive).toContain('/plan.md');
    expect(directive).toContain('Keep task IDs.');
    expect(directive).toContain('Do NOT call any tools');
    expect(directive.slice(directive.indexOf('Your summary should include'))).toBe(
      standard
        .slice(standard.indexOf('Your summary should include'))
        .replace(
          '<analysis>\n[Your thought process, ensuring all points are covered thoroughly and accurately]\n</analysis>\n',
          '',
        )
        .replace(
          'an <analysis> block followed by a <summary> block',
          'a <summary> block only',
        ),
    );
  });

  // 【補足】非 Qwen モデル・不明なモデル（undefined）では、従来どおり <analysis> を求める標準の指示になること。
  it('keeps non-Qwen and unknown compact models unchanged', () => {
    for (const model of [
      undefined,
      nonQwen,
      { key: 'custom/not-qwen', displayName: 'Other' },
    ]) {
      expect(buildCompactDirective(config, undefined, model)).toContain(
        'wrap your analysis in <analysis>',
      );
    }
  });
});
