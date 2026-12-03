/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import { getConfigValue } from '../config-service/index.js';
import {
  _resetPromptPolicyForTesting,
  getPromptPolicySnapshot,
} from '../config-service/features/promptPolicy.js';
import { SystemPromptAssembler } from './system-prompt-assembler.js';
import { systemPromptToText } from './system-prompt.js';
import { createTurnPromptResolver } from './turn-prompt-resolver.js';
import { SIMPLE_SYSTEM_PROMPT_ENV } from './bundle-resolver.js';
import { BRAND_FIXED_ENV_PREFIX } from '../config/brand.js';
import type { QoderListedModel } from '../qoder/models/qoder-model-fields.js';
import { testListedModel } from '../test-utils/listed-model.js';

// 【補足】このファイルの役割: システムプロンプトの「# Frontend Design Guidance」（UI/フロントエンド作業時の
// 設計指針）セクションの出し分けを、ターン単位の組み立て（turn-prompt-resolver.ts の
// createTurnPromptResolver()）を通して結合的に検証するテスト。
// 出し分けの入力は次の 3 つ:
// - 環境変数 QWEN_FRONTEND_GUIDANCE（'1' で強制有効、'0' で強制無効、未設定でポリシーに従う）
// - リモートのプロンプトポリシー behaviorByModel[モデルキー] の frontendGuidance（有効化）と
//   frontendGuidanceText（組み込み文面の代わりに使う差し替え文面）
// - 使用モデル（モデルキー、組み込みモデルかどうか）
// また full バンドルにある旧来の文言（legacy）は、新セクションが有効なときは出さない（重複防止）。

// 【補足】既定の接頭辞なら QWEN_FRONTEND_GUIDANCE という環境変数名になる。
const FRONTEND_GUIDANCE_ENV = `${BRAND_FIXED_ENV_PREFIX}FRONTEND_GUIDANCE`;

// 【補足】設定サービスをモック化し、getConfigValue() の戻り値（＝リモートのプロンプトポリシー）を
// テスト内で自由に差し替えられるようにする。実際の設定サービスへの通信や購読を避ける目的。
vi.mock('../config-service/index.js', () => ({
  getConfigValue: vi.fn(),
  subscribeConfigValue: vi.fn(),
}));

// 【補足】モデルプロバイダー管理の偽物。モデル情報を引数で渡さなかったとき、getModel() で現在のモデルを引く。
// marker: 新セクションの見出し / builtin: 組み込み文面の一節 / legacy: full バンドルの旧来の文言の一節。
const manager = { getModel: vi.fn() };
const marker = '# Frontend Design Guidance';
const builtin =
  'Make the details users need to distinguish or understand clear in context.';
const legacy = 'For UI or frontend changes, start the dev server';

// 【補足】_resetPromptPolicyForTesting() はポリシーのキャッシュ（最後に有効だった値）を消す。
// これを怠ると前のテストのポリシーが残り、テスト同士が干渉する。
afterEach(() => {
  manager.getModel.mockReset();
  vi.unstubAllEnvs();
  vi.mocked(getConfigValue).mockReset();
  _resetPromptPolicyForTesting();
});

// 【補足】full/lean × 2 種類のモデルキーで、1 本の長いシナリオを実行する。
// ターンをまたいだりモデルを切り替えたりしたときに、セクションが正しく付け外し・差し替えされるかを順に確認する。
it.each([
  ['full', 'lmodel'],
  ['lean', 'lmodel'],
  ['full', 'qmodel_latest'],
  ['lean', 'qmodel_latest'],
] as const)(
  'gates and replaces the %s frontend section for %s across turns and model switches',
  async (bundle, key) => {
    const duck: QoderListedModel = testListedModel(key, {
      display_name: 'QoDuck',
    });
    vi.stubEnv(SIMPLE_SYSTEM_PROMPT_ENV, bundle === 'lean' ? '1' : '0');
    vi.stubEnv(FRONTEND_GUIDANCE_ENV, undefined);
    const assembler = new SystemPromptAssembler({ sessionId: bundle });
    const getModel = manager.getModel.mockReturnValue(duck);
    // 【補足】turn(): 1 ターン分のプロンプト解決関数（resolver）を作る。
    // createTurnPromptResolver() はターン開始時点のポリシー等を「スナップショット」として固定し、
    // 返す関数 resolve(modelKey, model?) でそのターンのシステムプロンプトを組み立てる。
    // keepCodingInstructions=false は、コーディング向け指示を外す出力スタイルを模擬する。
    // overrideSystemPrompt を渡すとプロンプト全体を固定本文で置き換える。
    // agentLoopContext は必要なメソッドだけを持つ偽の設定（`as unknown as` で型を合わせている）。
    const turn = (
      keepCodingInstructions = true,
      overrideSystemPrompt?: string,
    ) =>
      createTurnPromptResolver({
        overrideSystemPrompt,
        promptSurface: 'sdk',
        sessionId: bundle,
        cwd: '/workspace',
        assembler,
        sdkMemoryState: { owner: 'none' },
        agentLoopContext: {
          config: {
            hasModelProviderManager: () => true,
            getModelProviderManager: () => manager,
            isAutoMemoryEnabled: () => false,
            getWorkingDir: () => process.cwd(),
            getWorkspaceContext: () => ({
              getDirectories: () => [process.cwd()],
            }),
            getLanguage: () => undefined,
            getOutputStyle: () => ({
              name: 'test',
              prompt: '',
              keepCodingInstructions,
            }),
            getSkillManager: () => ({ getModelVisibleSkills: () => [] }),
          },
          toolRegistry: { getAllToolNames: () => [] },
        } as unknown as AgentLoopContext,
      });
    // 【補足】setPolicy(): 現在のモデルキー用のポリシー（behaviorByModel[key]）を設定する。
    // render(): resolver で組み立てたプロンプトをテキスト化する。
    // `Awaited<ReturnType<typeof turn>>` は「turn() の戻り値の Promise を解決した型」＝ resolve 関数の型。
    const setPolicy = (profile: Record<string, unknown>) =>
      vi.mocked(getConfigValue).mockReturnValue({
        behaviorByModel: { [key]: profile },
      });
    const render = async (
      resolve: Awaited<ReturnType<typeof turn>>,
      model: QoderListedModel = duck,
    ) => systemPromptToText((await resolve(model.key, model)).blocks);

    // 【補足】(1) 基準: 何も指定しなければセクションは出ない。旧来の文言は full バンドルのみにある。
    const baseline = await render(await turn());
    expect(baseline).not.toContain(marker);
    expect(baseline.includes(legacy)).toBe(bundle === 'full');
    // 【補足】(2) 環境変数 '1' で強制有効 → どのモデルでも組み込み文面が出る。
    vi.stubEnv(FRONTEND_GUIDANCE_ENV, '1');
    const forced = await turn();
    expect(await render(forced)).toContain(builtin);
    expect(await render(forced, { ...duck, key: 'other' })).toContain(builtin);
    vi.stubEnv(FRONTEND_GUIDANCE_ENV, undefined);
    // 【補足】(3) 差し替え文面だけ指定しても有効化フラグが無ければ出ない。
    // フラグを立てると組み込み文面が 1 回だけ出て（split で 2 分割 = 見出しが 1 つ）、旧来の文言は消える。
    setPolicy({ frontendGuidanceText: 'remote only' });
    expect(await render(await turn())).toBe(baseline);
    setPolicy({ frontendGuidance: true });
    const builtInText = await render(await turn());
    expect(builtInText).toContain(builtin);
    expect(builtInText.split(marker)).toHaveLength(2);
    expect(builtInText).not.toContain(legacy);

    setPolicy({
      frontendGuidance: true,
      frontendGuidanceText: '- First variant',
    });
    // 【補足】(4) 有効化 + 差し替え文面 → 見出しの後に差し替え文面が入り、組み込み文面は出ない。
    // 同じターン（first）でも、ポリシー対象外のモデル（別キー・カスタムモデル・ユーザー登録モデル・
    // 独自接続先のモデル）に切り替えると基準に戻る。表示名（displayName）は判定に影響しない。
    const first = await turn();
    const firstText = await render(first);
    expect(firstText).toContain(marker + '\n\n- First variant');
    expect(firstText).not.toContain(builtin);
    expect(await render(first, { ...duck, key: 'other' })).toBe(baseline);
    expect(await render(first, { ...duck, source: 'custom' })).toBe(baseline);
    expect(await render(first, { ...duck, catalogSource: 'user' })).toBe(
      baseline,
    );
    expect(await render(first, { ...duck, connection: {} })).toBe(baseline);
    for (const displayName of ['Other', '显示名称', '']) {
      expect(await render(first, { ...duck, displayName })).toBe(firstText);
    }
    // 【補足】モデル情報を引数で渡す限り manager.getModel() は呼ばれない。
    // 渡さない場合は getModel() で引き、キーの大文字小文字が違う（'LMODEL'）と別モデル扱いで基準に戻る。
    // override の固定本文を使うとセクションは付かない。
    expect(await render(first)).toBe(firstText);
    expect(getModel).not.toHaveBeenCalled();
    expect(systemPromptToText((await first(duck.key)).blocks)).toBe(firstText);
    getModel.mockReturnValue({ ...duck, key: 'LMODEL' });
    expect(systemPromptToText((await first(duck.key)).blocks)).toBe(baseline);
    getModel.mockReturnValue(duck);
    const fixed = await render(await turn(true, 'fixed'));
    expect(fixed).toMatch(/\n\nfixed$/);
    expect(fixed).not.toContain(marker);

    setPolicy({
      frontendGuidance: true,
      frontendGuidanceText: '- Second variant',
    });
    // 【補足】(5) ポリシーを更新しても、既存のターン（first）は開始時のスナップショットのまま変わらない。
    // 新しいターンから新しい文面になる。コーディング指示を外す出力スタイルではセクションも旧来の文言も出ない。
    expect(await render(first)).toBe(firstText);
    const secondText = await render(await turn());
    expect(secondText).toContain('- Second variant');
    expect(secondText).not.toContain('- First variant');
    const noCoding = await render(await turn(false));
    expect(noCoding).not.toContain(marker);
    expect(noCoding).not.toContain(legacy);

    // 【補足】(6) 環境変数はポリシーより優先: '0' ならポリシーで有効でも出ない、
    // '1' ならポリシーで無効でも出る（差し替え文面はポリシーのものが使われる）。
    setPolicy({ frontendGuidance: true });
    expect(await render(await turn())).toBe(builtInText);
    vi.stubEnv(FRONTEND_GUIDANCE_ENV, '0');
    expect(await render(await turn())).toBe(baseline);
    vi.stubEnv(FRONTEND_GUIDANCE_ENV, '1');
    setPolicy({
      frontendGuidance: false,
      frontendGuidanceText: '- First variant',
    });
    expect(await render(await turn())).toBe(firstText);

    vi.stubEnv(FRONTEND_GUIDANCE_ENV, undefined);
    vi.mocked(getConfigValue).mockReturnValue({
      behaviorByModel: {
        lmodel: { frontendGuidance: true, frontendGuidanceText: '- Duck UI' },
        qmodel_latest: {
          frontendGuidance: true,
          frontendGuidanceText: '- Qmodel UI',
        },
        disabled: { frontendGuidance: false },
      },
    });
    // 【補足】(7) モデル別の設定: モデルを行き来しても、それぞれのモデルの文面だけが出る（混ざらない）。
    // 無効指定・未設定のモデルは基準どおり。
    const byModel = await turn();
    for (const [modelKey, text, otherText] of [
      ['lmodel', '- Duck UI', '- Qmodel UI'],
      ['qmodel_latest', '- Qmodel UI', '- Duck UI'],
      ['lmodel', '- Duck UI', '- Qmodel UI'],
    ]) {
      const result = await render(byModel, { ...duck, key: modelKey });
      expect(result).toContain(marker + '\n\n' + text);
      expect(result).not.toContain(otherText);
      expect(result).not.toContain(legacy);
    }
    for (const modelKey of ['disabled', 'unconfigured']) {
      expect(await render(byModel, { ...duck, key: modelKey })).toBe(baseline);
    }
    vi.mocked(getConfigValue).mockReturnValue({
      behaviorByModel: {
        lmodel: { frontendGuidance: true },
        qmodel_latest: { frontendGuidance: false },
      },
    });
    // 【補足】(8) ポリシー変更後も既存ターン（byModel）は古いスナップショットを使い続け、
    // 新しいターン（nextTurn）では新ポリシー（qmodel_latest は無効、lmodel は組み込み文面）になる。
    expect(await render(byModel, { ...duck, key: 'qmodel_latest' })).toContain(
      '- Qmodel UI',
    );
    const nextTurn = await turn();
    expect(await render(nextTurn, { ...duck, key: 'qmodel_latest' })).toBe(
      baseline,
    );
    expect(await render(nextTurn, { ...duck, key: 'lmodel' })).toContain(
      builtin,
    );
  },
);

// 【補足】リモートから不正な差し替え文面（数値・null・未定義・空文字・空白のみ）が届いた場合、
// ポリシーのスナップショットを更新せず、直前の有効なものをそのまま（同一オブジェクトで）使い続けることを確認する。
// 前後の空白は正規化される（'  first\n' → 'first'）。不正値で設定が消えるとガイダンスが突然外れてしまうため。
it.each([42, null, undefined, '', '   '])(
  'retains the last valid policy for invalid frontend text %j',
  (text) => {
    const profile = (value: unknown) => ({
      behaviorByModel: {
        lmodel: { frontendGuidance: true, frontendGuidanceText: value },
      },
    });
    vi.mocked(getConfigValue).mockReturnValue(profile('  first\n'));
    const previous = getPromptPolicySnapshot();
    expect(previous.behaviorByModel?.['lmodel']?.frontendGuidanceText).toBe(
      'first',
    );
    vi.mocked(getConfigValue).mockReturnValue(profile(text));
    expect(getPromptPolicySnapshot()).toBe(previous);
  },
);
