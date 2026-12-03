/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ComponentProps } from 'react';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import type { Config, SkillConfig } from '@qwen-code/qwen-code-core';
import { LoadedSettings, SettingScope } from '../../../config/settings.js';
import { setLanguageAsync } from '../../../i18n/index.js';
import { KeypressProvider } from '../../contexts/KeypressContext.js';
import {
  isSlowTestHost,
  slowHostBudgetMs,
} from '../../../test-utils/slow-test-host.js';
import { SkillsManagerDialog } from './SkillsManagerDialog.js';

// 【補足】このファイルの役割: `/skills` ダイアログ（SkillsManagerDialog.tsx）の「レイアウト」と
// キー操作の結合テスト。ink-testing-library で実際に描画し、stdin にキー入力を書き込んで、
// - 与えられた端末の高さ（availableTerminalHeight）の行数を絶対にはみ出さないこと
// - 切り替え可能な行を優先し、ロック済みスキルは残りの行に表示 or「N locked not shown」に要約すること
// - 高さが極端に小さいときの bare モード（検索欄を出さない最小表示）でも j/k/Enter/Esc が効くこと
// - Esc での保存（settings.setValues）やスキル再読み込みが行われること
// などを検証する。SkillsManagerDialog.test.tsx が補助関数の単体テストなのに対し、こちらは画面全体を見る。

// The macOS nightly legs run on contended 3-core hosts where the ink
// keypress-to-render chain can exceed vi.waitFor's 1s default budget: the
// "picks the nonfirst highlighted skill" case failed dispatch 43626431399
// and 43639080277 at ~1.4-1.9s with the selection never rendered in time.
// Same fix as SubscriptionDialog.test.tsx — give every render wait the
// repo's contended-host budget. vi.waitFor's timeout is per-call (vitest
// hardcodes the 1s default), so route all waits through this helper.
//
// 日本語
// macOS のナイトリー（nightly）ジョブは 3 コアの混雑したホストで動き、ink の「キー入力 → 再描画」の
// 連鎖が vi.waitFor のデフォルト待ち時間 1 秒を超えることがある。実際に「picks the nonfirst highlighted
// skill」のケースがジョブ 43626431399 と 43639080277 で約 1.4〜1.9 秒かかり、選択状態が間に合わず失敗した。
// SubscriptionDialog.test.tsx と同じ対処として、すべての描画待ちにリポジトリ共通の「混雑ホスト用」の
// 待ち時間を与える。vi.waitFor のタイムアウトは呼び出しごとの指定で（vitest は 1 秒のデフォルトを
// 固定値で持つ）、全体設定では変えられないため、すべての待ちをこのヘルパー経由にしている。
// 【補足】slowHostBudgetMs(通常, 低速ホスト) は、低速ホストと判定されたときだけ大きい方を返す。
const WAIT_FOR_TIMEOUT = slowHostBudgetMs(5_000, 15_000);
const waitForRender = (assertion: () => void | Promise<void>) =>
  vi.waitFor(assertion, { timeout: WAIT_FOR_TIMEOUT });
// A slow host's 15s render-wait budget must sit UNDER the case ceiling, or a
// starved wait reports an opaque runner timeout instead of its own assertion.
// Give any slow host (not only the macOS runner the config keys on) headroom;
// the fast arm inherits the lane grant so it never outranks the autofix gate.
//
// 日本語
// 低速ホストでの描画待ち上限（15 秒）は、テストケース自体の上限（ceiling）より小さくなければならない。
// そうでないと、待ちきれなかったときに自分のアサーション失敗ではなく、原因の分からない
// 「テストランナーのタイムアウト」として報告されてしまう。設定がキーにしている macOS ランナーに限らず、
// あらゆる低速ホストに余裕を持たせる。高速側（undefined）はレーン（実行グループ）既定の上限を引き継ぐので、
// 自動修正（autofix）ゲートの上限を超えることはない。
const CEILING_MS = isSlowTestHost() ? 60_000 : undefined;

// 【補足】テスト用のスキル一覧。lockedSkills（one〜five）は createSettings() の既定値で
// User スコープの skills.disabled に入るためロック済みになる。mixedSkills は後半（six〜ten）が
// 切り替え可能なスキル。manyLockedSkills はロック行が大量にある場合の表示確認用。
const lockedSkills: SkillConfig[] = ['one', 'two', 'three', 'four', 'five'].map(
  (name) => ({
    name,
    description: `${name} skill`,
    level: 'user',
    filePath: `/skills/${name}/SKILL.md`,
    body: '',
  }),
);
const mixedSkills: SkillConfig[] = [
  ...lockedSkills,
  ...['six', 'seven', 'eight', 'nine', 'ten'].map((name) => ({
    name,
    description: `${name} skill`,
    level: 'user' as const,
    filePath: `/skills/${name}/SKILL.md`,
    body: '',
  })),
];
const manyLockedSkills: SkillConfig[] = Array.from({ length: 12 }, (_, i) => {
  const name = `locked-${String(i + 1).padStart(2, '0')}`;
  return {
    name,
    description: `${name} skill`,
    level: 'user' as const,
    filePath: `/skills/${name}/SKILL.md`,
    body: '',
  };
});

// 【補足】SkillManager を持つ最小の偽 Config を作る。listSkills はスキル一覧を非同期で返し、
// suppressNextSlashReload / notifyConfigChanged は Esc で保存したときに呼ばれることを検証するためのモック。
function createConfig(skills: SkillConfig[]): Config {
  const skillManager = {
    listSkills: vi.fn().mockResolvedValue(skills),
    suppressNextSlashReload: vi.fn(),
    notifyConfigChanged: vi.fn(async () => undefined),
  };
  return {
    getSkillManager: () => skillManager,
    isSkillEnabled: vi.fn().mockReturnValue(true),
  } as unknown as Config;
}

// 【補足】本物の LoadedSettings を組み立てる。引数の順序は system, systemDefaults, user, workspace で、
// 3 番目（user）の skills.disabled に指定したスキルが「上位スコープでロック済み」になる。
// 5 番目の true はワークスペースが信頼済み（trusted）であることを表す。
function createSettings(
  disabled = lockedSkills.map((skill) => skill.name),
): LoadedSettings {
  return new LoadedSettings(
    { path: '', settings: {}, originalSettings: {} },
    { path: '', settings: {}, originalSettings: {} },
    {
      path: '',
      settings: { skills: { disabled } },
      originalSettings: {},
    },
    { path: '', settings: {}, originalSettings: {} },
    true,
    new Set(),
  );
}

type DialogProps = ComponentProps<typeof SkillsManagerDialog>;

function dialog(overrides: Partial<DialogProps> = {}) {
  return (
    <KeypressProvider kittyProtocolEnabled={false}>
      <SkillsManagerDialog
        settings={createSettings()}
        config={createConfig(mixedSkills)}
        addItem={vi.fn()}
        onClose={vi.fn()}
        reloadCommands={vi.fn()}
        setInputBuffer={vi.fn()}
        {...overrides}
      />
    </KeypressProvider>
  );
}

// 【補足】ダイアログを描画するヘルパー。columns を指定すると端末の横幅を擬似的に変えて再描画し、
// 狭い端末での折り返しや行数の増加を検証できるようにする。
function renderDialog(overrides: Partial<DialogProps> = {}, columns?: number) {
  const ui = dialog(overrides);
  const result = render(ui);
  if (columns !== undefined) {
    Object.defineProperty(result.stdout, 'columns', { value: columns });
    result.rerender(ui);
  }
  return result;
}

describe('SkillsManagerDialog', { timeout: CEILING_MS }, () => {
  // 【補足】さまざまな高さで、描画結果の行数が availableTerminalHeight 以下に収まることを確認する。
  it.each([18, 12, 11, 6, 5, 1])(
    'keeps the interactive list within a %i-row budget',
    async (availableTerminalHeight) => {
      const { lastFrame } = renderDialog({ availableTerminalHeight });

      await waitForRender(() => expect(lastFrame()).toContain('eight skill'));
      expect(lastFrame()?.split('\n').length).toBeLessThanOrEqual(
        availableTerminalHeight,
      );
    },
  );

  it('keeps bare-mode keys active without changing a retained query', async () => {
    // 【補足】検索中に高さを縮めて bare モード（検索欄なし）にしても、j/k による移動や Esc が効き、
    // 高さを戻したときに入力済みの検索語（six）が残っていることを確認する。
    // '\x7f' は Backspace、'\u001B' は Esc のキーコード。
    const settings = createSettings([]);
    const config = createConfig(mixedSkills.slice(5));
    const onClose = vi.fn();
    const renderAt = (availableTerminalHeight: number) =>
      dialog({ settings, config, onClose, availableTerminalHeight });
    const { stdin, lastFrame, rerender } = render(renderAt(18));

    await waitForRender(() => expect(lastFrame()).toContain('eight skill'));
    act(() => stdin.write('six'));
    await waitForRender(() => expect(lastFrame()).toContain('Search: six'));

    rerender(renderAt(5));
    await waitForRender(() => expect(lastFrame()).not.toContain('Search:'));
    expect(lastFrame()?.split('\n').length).toBeLessThanOrEqual(5);
    expect(lastFrame()).toContain('› [x] eight');

    act(() => {
      stdin.write('z');
      stdin.write('\x7f');
      stdin.write('\x7f');
    });
    act(() => stdin.write('j'));
    await waitForRender(() => expect(lastFrame()).toContain('› [x] nine'));
    act(() => stdin.write('k'));
    await waitForRender(() => expect(lastFrame()).toContain('› [x] eight'));

    act(() => stdin.write('\u001B'));
    await waitForRender(() => expect(onClose).toHaveBeenCalledTimes(1));

    rerender(renderAt(18));
    expect(lastFrame()).toContain('Search: six');
  });

  it('picks the visibly highlighted skill after entering bare mode', async () => {
    // 【補足】bare モードで見えているハイライト行（› の付いた eight）を Enter で選ぶと、
    // 入力欄に `/eight` が流し込まれダイアログが閉じることを確認する。
    const settings = createSettings([]);
    const config = createConfig(mixedSkills.slice(5));
    const onClose = vi.fn();
    const setInputBuffer = vi.fn();
    const renderAt = (availableTerminalHeight: number) =>
      dialog({
        settings,
        config,
        onClose,
        setInputBuffer,
        availableTerminalHeight,
      });
    const { stdin, lastFrame, rerender } = render(renderAt(18));

    await waitForRender(() => expect(lastFrame()).toContain('eight skill'));
    act(() => stdin.write('six'));
    await waitForRender(() => expect(lastFrame()).toContain('Search: six'));

    rerender(renderAt(5));
    await waitForRender(() => expect(lastFrame()).toContain('› [x] eight'));
    act(() => stdin.write('\r'));

    await waitForRender(() =>
      expect(setInputBuffer).toHaveBeenCalledWith('/eight'),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('prioritizes unlocked rows and summarizes locked skills', async () => {
    // 【補足】切り替え可能な行を優先表示し、入りきらないロック済みスキルは件数だけ要約すること。
    const { lastFrame } = renderDialog({ availableTerminalHeight: 18 });

    await waitForRender(() => expect(lastFrame()).toContain('six skill'));
    expect(lastFrame()).toContain('5 locked not shown');
    expect(lastFrame()).not.toContain('one skill');
    expect(lastFrame()?.split('\n').length).toBeLessThanOrEqual(18);
  });

  it.each([
    [12, 5],
    [5, 2],
    [1, 5],
  ])(
    'summarizes omitted locked skills at %i rows',
    async (availableTerminalHeight, hiddenCount) => {
      const { lastFrame } = renderDialog({
        config: createConfig(lockedSkills),
        availableTerminalHeight,
      });

      await waitForRender(() =>
        expect(lastFrame()).toContain(`${hiddenCount} locked not shown`),
      );
      expect(lastFrame()).not.toContain('[x]');
      expect(lastFrame()?.split('\n').length).toBeLessThanOrEqual(
        availableTerminalHeight,
      );
    },
  );

  it('searches both unlocked and locked rows when constrained', async () => {
    // 【補足】高さが制限されていても、検索は切り替え可能な行とロック済みの行の両方を対象にすること。
    const { stdin, lastFrame } = renderDialog({
      availableTerminalHeight: 8,
    });

    await waitForRender(() => expect(lastFrame()).toContain('eight skill'));
    act(() => stdin.write('six'));
    await waitForRender(() => expect(lastFrame()).toContain('six skill'));
    expect(lastFrame()).toContain('1 / 10 skills');

    act(() => stdin.write('\u001B'));
    await waitForRender(() => expect(lastFrame()).not.toContain('Search: six'));
    act(() => stdin.write('one'));
    await waitForRender(() => expect(lastFrame()).toContain('one skill'));
    expect(lastFrame()).toContain('1 / 10 skills');
    expect(lastFrame()).toContain('[locked: User]');
    expect(lastFrame()).not.toContain('No skills match the search.');
    expect(lastFrame()?.split('\n').length).toBeLessThanOrEqual(8);
  });

  it.each([
    [100, 0],
    [23, 0],
    [22, 1],
  ])(
    'allocates remaining rows to locked skills at %i rows',
    async (height, hidden) => {
      // 【補足】切り替え可能な行を描画した後の残り行がロック済みスキルに割り当てられること。
      // [高さ, 隠れる件数] の組で、高さ 22 だと 1 件が「locked not shown」に回る境界を確認している。
      const { lastFrame } = renderDialog({ availableTerminalHeight: height });
      await waitForRender(() => expect(lastFrame()).toContain('six skill'));
      const frame = lastFrame() ?? '';
      expect(frame.split('\n').length).toBeLessThanOrEqual(height);
      expect((frame.match(/\[locked: User\]/g) ?? []).length).toBe(5 - hidden);
      expect(frame).toContain('one skill');
      if (hidden) {
        expect(frame).toContain(`${hidden} locked not shown`);
        expect(frame).not.toContain('two skill');
      } else {
        expect(frame).toContain('two skill');
        expect(frame).not.toContain('locked not shown');
      }
    },
  );

  it.each([6, 7, 12, 13, 100])(
    'reports a locked-only search truthfully at %i rows',
    async (availableTerminalHeight) => {
      // 【補足】ロック済みのスキルだけがヒットする検索でも「一致なし」と誤表示しないこと。
      // また、ロック行は選択できないので Enter を押しても入力欄に流し込まず、閉じもしないこと。
      const onClose = vi.fn();
      const setInputBuffer = vi.fn();
      const { stdin, lastFrame } = renderDialog({
        availableTerminalHeight,
        onClose,
        setInputBuffer,
      });
      await waitForRender(() => expect(lastFrame()).toContain('eight skill'));
      act(() => stdin.write('one'));
      await waitForRender(() => expect(lastFrame()).toContain('1 / 10 skills'));
      const frame = lastFrame() ?? '';
      expect(frame).not.toContain('No skills match the search.');
      expect(frame).not.toContain('[x]');
      expect(frame.split('\n').length).toBeLessThanOrEqual(
        availableTerminalHeight,
      );
      if (availableTerminalHeight === 6 || availableTerminalHeight === 12) {
        expect(frame).toContain('1 locked not shown');
        expect(frame).not.toContain('one skill');
      } else {
        expect(frame).toContain('one skill');
        expect(frame).toContain('[locked: User]');
      }
      act(() => stdin.write('\r'));
      // 【補足】setTimeout(…, 0) でイベントループを 1 周回し、Enter の処理が終わるのを待ってから「呼ばれていない」を確認する。
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(setInputBuffer).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    },
  );

  it('does not report hidden locked matches for a search with no matches', async () => {
    // 【補足】何もヒットしない検索では、ロック済みの隠れた一致件数を報告しないこと。
    const { stdin, lastFrame } = renderDialog({
      config: createConfig(lockedSkills),
      availableTerminalHeight: 12,
    });
    await waitForRender(() =>
      expect(lastFrame()).toContain('5 locked not shown'),
    );
    act(() => stdin.write('missing'));
    await waitForRender(() =>
      expect(lastFrame()).toContain('No skills match the search.'),
    );
    expect(lastFrame()).toContain('0 / 5 skills');
    expect(lastFrame()).not.toContain('locked not shown');
    expect(lastFrame()?.split('\n').length).toBeLessThanOrEqual(12);
  });

  it('restores locked search results after full, compact and bare transitions', async () => {
    // 【補足】高さを 100 → 6 → 5（bare）→ 100 と変えても、ロック行を対象にした検索結果が復元されること。
    const settings = createSettings();
    const config = createConfig(mixedSkills);
    const atHeight = (availableTerminalHeight: number) =>
      dialog({ settings, config, availableTerminalHeight });
    const { stdin, lastFrame, rerender } = render(atHeight(100));
    await waitForRender(() => expect(lastFrame()).toContain('one skill'));
    act(() => stdin.write('one'));
    await waitForRender(() => expect(lastFrame()).toContain('1 / 10 skills'));
    rerender(atHeight(6));
    await waitForRender(() =>
      expect(lastFrame()).toContain('1 locked not shown'),
    );
    rerender(atHeight(5));
    await waitForRender(() => expect(lastFrame()).toContain('eight skill'));
    expect(lastFrame()).not.toContain('Search:');
    expect(lastFrame()?.split('\n').length).toBeLessThanOrEqual(5);
    rerender(atHeight(100));
    await waitForRender(() => expect(lastFrame()).toContain('one skill'));
    expect(lastFrame()).toContain('Search: one');
    expect(lastFrame()).toContain('1 / 10 skills');
    expect(lastFrame()).not.toContain('eight skill');
  });

  it('picks the nonfirst highlighted skill and preserves its disabled neighbor', async () => {
    // 【補足】先頭以外のハイライト行（nine）を選べること、および無効化されている隣の行（eight）の状態を壊さないこと。
    // isSkillEnabled をモックして eight だけを無効（[ ]）にしている。
    const config = createConfig(mixedSkills);
    vi.mocked(config.isSkillEnabled).mockImplementation(
      (skill) => skill.name !== 'eight',
    );
    const setInputBuffer = vi.fn();
    const onClose = vi.fn();
    const { stdin, lastFrame } = renderDialog({
      config,
      setInputBuffer,
      onClose,
      availableTerminalHeight: 18,
    });
    // `[x] nine` only paints after the dialog's selectedKeys effect, and a
    // child's passive effects (MultiSelect's keypress subscription) flush
    // before it — so this frame also guarantees the list is listening. On the
    // bare first frame the subscription may still be pending, and a 'j' sent
    // then is dropped for good (the selection frame that follows does not
    // replay it).
    //
    // 日本語
    // `[x] nine` はダイアログの selectedKeys の副作用（effect）の後で初めて描画される。子コンポーネントの
    // パッシブ副作用（MultiSelect のキー入力購読）はそれより先に実行されるので、このフレームが見えれば
    // 一覧がキー入力を受け付ける状態になっていることも保証される。最初の素のフレームの時点では購読が
    // まだ済んでいないことがあり、そのとき送った 'j' は失われる（後続の選択状態のフレームは再送しない）。
    await waitForRender(() => {
      expect(lastFrame()).toContain('› [ ] eight');
      expect(lastFrame()).toContain('[x] nine');
    });
    act(() => stdin.write('j'));
    await waitForRender(() => expect(lastFrame()).toContain('› [x] nine'));
    act(() => stdin.write('\r'));
    await waitForRender(() =>
      expect(setInputBuffer).toHaveBeenCalledWith('/nine'),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows every locked skill without a height constraint', async () => {
    // 【補足】高さの制限がない場合は、ロック済みスキルを要約せず全件表示すること。
    const { lastFrame } = renderDialog({
      settings: createSettings(manyLockedSkills.map((skill) => skill.name)),
      config: createConfig(manyLockedSkills),
    });

    await waitForRender(() => expect(lastFrame()).toContain('locked-12'));
    expect(lastFrame()).toContain('locked-01');
    expect(lastFrame()).toContain(
      'Locked by settings entries you cannot toggle here:',
    );
    expect(lastFrame()).not.toContain('12 locked not shown');
  });

  it('shows locked-only search results without an empty state', async () => {
    // 【補足】ロック済みだけがヒットする検索で、「一致なし」の空表示を出さないこと。
    const { stdin, lastFrame } = renderDialog();

    await waitForRender(() => expect(lastFrame()).toContain('eight skill'));
    act(() => stdin.write('one'));

    await waitForRender(() => expect(lastFrame()).toContain('one skill'));
    expect(lastFrame()).toContain(
      'Locked by settings entries you cannot toggle here:',
    );
    expect(lastFrame()).not.toContain('No skills match the search.');
    expect(lastFrame()).not.toContain('[x]');
  });

  it('persists toggles and refreshes skills on escape', async () => {
    // 【補足】スペースで eight を無効化して Esc で閉じると、
    // 1. Workspace スコープの skills.disabled に ['eight'] が保存される（setValues）
    // 2. スラッシュコマンドが再読み込みされる（reloadCommands）
    // 3. SkillManager に設定変更が通知される（自前の再読み込みとの二重実行を suppressNextSlashReload で抑止）
    // ことを確認する。
    const settings = createSettings();
    const setValues = vi
      .spyOn(settings, 'setValues')
      .mockImplementation(() => undefined);
    const config = createConfig(mixedSkills);
    const skillManager = config.getSkillManager()!;
    const reloadCommands = vi.fn();
    const onClose = vi.fn();
    const { stdin, lastFrame } = renderDialog({
      settings,
      config,
      reloadCommands,
      onClose,
    });

    await waitForRender(() => expect(lastFrame()).toContain('› [x] eight'));
    act(() => stdin.write(' '));
    await waitForRender(() => expect(lastFrame()).toContain('› [ ] eight'));
    act(() => stdin.write('\u001B'));

    await waitForRender(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(setValues).toHaveBeenCalledWith([
      {
        scope: SettingScope.Workspace,
        key: 'skills.disabled',
        value: ['eight'],
      },
    ]);
    expect(reloadCommands).toHaveBeenCalledTimes(1);
    expect(skillManager.suppressNextSlashReload).toHaveBeenCalledTimes(1);
    expect(skillManager.notifyConfigChanged).toHaveBeenCalledTimes(1);
  });

  it('keeps the translated title on one row at narrow widths', async () => {
    // 【補足】カタルーニャ語（ca）の長いタイトルでも、幅 26 列で高さ予算内に収まること。
    // 言語設定はグローバルなので、finally で必ず英語に戻して他のテストへの影響を防ぐ。
    await setLanguageAsync('ca');
    const result = renderDialog({ availableTerminalHeight: 12 }, 26);
    try {
      await waitForRender(() =>
        expect(result.lastFrame()).toContain('Gestiona'),
      );
      expect(result.lastFrame()?.split('\n').length).toBeLessThanOrEqual(12);
    } finally {
      result.unmount();
      await setLanguageAsync('en');
    }
  });

  it('keeps item rows within the height budget at 10 columns', async () => {
    // 【補足】幅 10 列という極端に狭い端末でも、行が折り返されて高さ予算を超えないこと。
    const { lastFrame } = renderDialog(
      {
        settings: createSettings([]),
        availableTerminalHeight: 16,
      },
      10,
    );

    await waitForRender(() => expect(lastFrame()).toContain('[x]'));
    expect(lastFrame()?.split('\n').length).toBeLessThanOrEqual(16);
  });

  it.each([
    ['loading', 1, false],
    ['loading', 6, false],
    ['loading', 12, false],
    ['error', 1, true],
    ['error', 6, true],
    ['error', 12, true],
  ])(
    'keeps %s state within a %i-row budget',
    async (_state, availableTerminalHeight, rejects) => {
      // 【補足】読み込み中（Promise が解決しない）と読み込み失敗（reject）の各状態でも高さ予算を守ること。
      const listSkills = rejects
        ? vi.fn().mockRejectedValue(new Error('load failed'))
        : vi.fn(() => new Promise<SkillConfig[]>(() => undefined));
      const config = {
        getSkillManager: () => ({ listSkills }),
      } as unknown as Config;
      const { lastFrame } = renderDialog({
        config,
        availableTerminalHeight,
      });

      await waitForRender(() =>
        expect(lastFrame()).toContain(
          rejects ? 'Failed to load skills' : 'Loading skills',
        ),
      );
      expect(lastFrame()?.split('\n').length).toBeLessThanOrEqual(
        availableTerminalHeight,
      );
    },
  );

  it('collapses multi-line descriptions', async () => {
    // 【補足】複数行の説明文は 1 行にまとめて表示されること（改行を空白に置き換える）。
    const skills: SkillConfig[] = [
      {
        name: 'multiline-locked',
        description: 'first line\nsecond line',
        level: 'user',
        filePath: '/skills/multiline-locked/SKILL.md',
        body: '',
      },
      {
        name: 'multiline',
        description: 'third line\nfourth line',
        level: 'user',
        filePath: '/skills/multiline/SKILL.md',
        body: '',
      },
    ];
    const { lastFrame } = renderDialog({
      settings: createSettings(['multiline-locked']),
      config: createConfig(skills),
    });

    await waitForRender(() => expect(lastFrame()).toContain('multiline'));
    expect(lastFrame()).toContain('first line second line');
    expect(lastFrame()).toContain('third line fourth line');
  });

  it('keeps a long search query within a narrow height budget', async () => {
    // 【補足】80 文字の長い検索語を入力しても、検索欄の折り返しで高さ予算を超えないこと。
    const { stdin, lastFrame } = renderDialog(
      { availableTerminalHeight: 12 },
      54,
    );

    await waitForRender(() => expect(lastFrame()).toContain('eight skill'));
    act(() => stdin.write('x'.repeat(80)));
    await waitForRender(() =>
      expect(lastFrame()).toContain('No skills match the search.'),
    );
    expect(lastFrame()?.split('\n').length).toBeLessThanOrEqual(12);
  });
});
