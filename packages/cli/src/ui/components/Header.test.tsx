/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Header, AuthDisplayType } from './Header.js';
import * as useTerminalSize from '../hooks/useTerminalSize.js';

// 【補足】このファイルの役割: Header コンポーネント（CLI 起動時に最上部へ出るバナー:
// ASCII ロゴ、バージョン、認証方式とモデル名、作業ディレクトリ）の単体テスト。
// 検証観点: 端末幅によるロゴの表示/非表示、認証種別ごとのラベル、サブスクリプションプランの表示、
// NO_COLOR 環境変数への対応、ホワイトラベル（独自ブランド）用のカスタムタイトル・
// サブタイトル・ASCII アートの扱い。
// 【補足】端末幅はモックした useTerminalSize で制御する（既定 120 列、テストにより 60/70 列）。
vi.mock('../hooks/useTerminalSize.js');
const useTerminalSizeMock = vi.mocked(useTerminalSize.useTerminalSize);

const defaultProps = {
  version: '1.0.0',
  authDisplayType: AuthDisplayType.QWEN_OAUTH,
  model: 'qwen-coder-plus',
  workingDirectory: '/home/user/projects/test',
};

describe('<Header />', () => {
  // 【補足】NO_COLOR（色出力を無効化する慣習的な環境変数）を各テスト前に消し、
  // 終了後に元の値へ戻す。環境変数はプロセス全体で共有されるので、戻さないと他テストに影響する。
  const originalNoColor = process.env['NO_COLOR'];

  beforeEach(() => {
    delete process.env['NO_COLOR'];
    useTerminalSizeMock.mockReturnValue({ columns: 120, rows: 24 });
  });

  afterEach(() => {
    if (originalNoColor === undefined) {
      delete process.env['NO_COLOR'];
    } else {
      process.env['NO_COLOR'] = originalNoColor;
    }
  });

  // 【補足】以下 2 件: 広い端末では大きな ASCII ロゴ（'██╔═══██╗' はその一部）を出し、
  // 狭い端末（60 列）ではロゴを隠してテキストの「>_ Qwen Code」だけにする。
  it('renders the ASCII logo on wide terminal', () => {
    const { lastFrame } = render(<Header {...defaultProps} />);
    expect(lastFrame()).toContain('██╔═══██╗');
  });

  it('hides the ASCII logo on narrow terminal', () => {
    useTerminalSizeMock.mockReturnValue({ columns: 60, rows: 24 });
    const { lastFrame } = render(<Header {...defaultProps} />);
    expect(lastFrame()).not.toContain('██╔═══██╗');
    expect(lastFrame()).toContain('>_ Qwen Code');
  });

  it('displays the version number', () => {
    const { lastFrame } = render(<Header {...defaultProps} />);
    expect(lastFrame()).toContain('v1.0.0');
  });

  // 【補足】バージョンが semver（1.0.0 形式）でない "unknown" などの場合、「vunknown」と
  // 不自然に v を付けず「(unknown)」と出すことを確認する。
  it('shows a non-semver fallback like "unknown" without a bogus "v" prefix', () => {
    const { lastFrame } = render(
      <Header {...defaultProps} version="unknown" />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('(unknown)');
    expect(frame).not.toContain('vunknown');
  });

  // 【補足】以下数件: 認証種別（Qwen OAuth / Coding Plan / API Key / 独自プロバイダー名 /
  // 未設定時の Unknown）ごとのラベルとモデル名の表示を確認する。
  it('displays auth type and model', () => {
    const { lastFrame } = render(<Header {...defaultProps} />);
    expect(lastFrame()).toContain('Qwen OAuth');
    expect(lastFrame()).toContain('qwen-coder-plus');
  });

  it('displays Coding Plan auth type', () => {
    const { lastFrame } = render(
      <Header
        {...defaultProps}
        authDisplayType={AuthDisplayType.CODING_PLAN}
      />,
    );
    expect(lastFrame()).toContain('Coding Plan');
  });

  it('displays API Key auth type', () => {
    const { lastFrame } = render(
      <Header {...defaultProps} authDisplayType={AuthDisplayType.API_KEY} />,
    );
    expect(lastFrame()).toContain('API Key');
  });

  // 【補足】Qwen サブスクリプションで契約プラン（plus / pro）が確認できている場合は、
  // 「Qwen Pro | [Qwen Subscription] モデル名」の形でプラン名も表示する。
  it.each(['plus', 'pro'] as const)(
    'shows the confirmed %s subscription plan and provider',
    (subscriptionPlan) => {
      const ui = render(
        <Header
          {...defaultProps}
          authDisplayType="Qwen Subscription"
          subscriptionPlan={subscriptionPlan}
          model="qwen3.8-max"
        />,
      );
      expect(ui.lastFrame()).toContain(
        `Qwen ${subscriptionPlan === 'pro' ? 'Pro' : 'Plus'} | [Qwen Subscription] qwen3.8-max`,
      );
      ui.unmount();
    },
  );

  // 【補足】プランが未確認（subscriptionPlan 未指定）なら、推測でプラン名を出さないこと。
  it('does not invent a plan when subscription membership is unconfirmed', () => {
    const ui = render(
      <Header
        {...defaultProps}
        authDisplayType="Qwen Subscription"
        model="qwen3.8-max"
      />,
    );
    expect(ui.lastFrame()).toContain('[Qwen Subscription] qwen3.8-max');
    expect(ui.lastFrame()).not.toContain('Qwen Pro');
    expect(ui.lastFrame()).not.toContain('Qwen Plus');
    ui.unmount();
  });

  it('displays custom provider auth labels as-is', () => {
    const { lastFrame } = render(
      <Header {...defaultProps} authDisplayType="OpenRouter" />,
    );
    expect(lastFrame()).toContain('OpenRouter');
    expect(lastFrame()).not.toContain('Unknown');
  });

  it('displays Unknown when auth type is not set', () => {
    const { lastFrame } = render(
      <Header {...defaultProps} authDisplayType={undefined} />,
    );
    expect(lastFrame()).toContain('Unknown');
  });

  it('displays working directory', () => {
    const { lastFrame } = render(<Header {...defaultProps} />);
    expect(lastFrame()).toContain('/home/user/projects/test');
  });

  it('renders with border around info panel', () => {
    const { lastFrame } = render(<Header {...defaultProps} />);
    expect(lastFrame()).toContain('┌');
    expect(lastFrame()).toContain('┐');
  });

  // 【補足】NO_COLOR 指定時はグラデーション色を付けずにロゴを出す（ロゴ自体は消えない）。
  it('renders plain text when NO_COLOR disables gradient colors', () => {
    process.env['NO_COLOR'] = '1';

    const { lastFrame } = render(<Header {...defaultProps} />);

    expect(lastFrame()).toContain('██╔═══██╗');
  });

  // 【補足】カスタムサブタイトル（例: 組み込みスキルの宣伝文）は、タイトルと認証行の間の
  // 空行（spacer）の位置に表示される。indexOf で文字列の出現位置を比べ、順序を確認している。
  it('renders the custom subtitle in place of the blank spacer row', () => {
    const { lastFrame } = render(
      <Header
        {...defaultProps}
        customBannerSubtitle="Built-in DataWorks Official Skills"
      />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Built-in DataWorks Official Skills');
    // Subtitle sits between the title and the auth line.
    // サブタイトルはタイトルと認証行の間に置かれる。
    const titleIdx = frame.indexOf('>_ Qwen Code');
    const subtitleIdx = frame.indexOf('Built-in DataWorks Official Skills');
    const authIdx = frame.indexOf('Qwen OAuth');
    expect(titleIdx).toBeLessThan(subtitleIdx);
    expect(subtitleIdx).toBeLessThan(authIdx);
  });

  // 【補足】サブスクリプション表示時は既定の空行だけを削る（タイトルの次行がプラン行）。
  // カスタムサブタイトルがあればそれは残し、タイトル → サブタイトル → プラン行の順になる。
  // 行番号の差（plan - title）が 1 か 2 かで判定している。
  it.each([undefined, 'Custom subtitle'])(
    'removes only the default subscription spacer and preserves subtitle %s',
    (customBannerSubtitle) => {
      useTerminalSizeMock.mockReturnValue({ columns: 60, rows: 24 });
      const ui = render(
        <Header
          {...defaultProps}
          authDisplayType="Qwen Subscription"
          subscriptionPlan="pro"
          model="qwen3.8-max"
          customBannerSubtitle={customBannerSubtitle}
        />,
      );
      const lines = (ui.lastFrame() ?? '').split('\n');
      const title = lines.findIndex((line) => line.includes('>_ Qwen Code'));
      const plan = lines.findIndex((line) =>
        line.includes('Qwen Pro | [Qwen Subscription]'),
      );
      expect(plan - title).toBe(customBannerSubtitle ? 2 : 1);
      if (customBannerSubtitle)
        expect(lines[title + 1]).toContain(customBannerSubtitle);
      ui.unmount();
    },
  );

  it('keeps the blank spacer row when no subtitle is set (back-compat)', () => {
    const { lastFrame } = render(<Header {...defaultProps} />);
    const frame = lastFrame() ?? '';
    // Title and auth still both render at their usual positions; the
    // spacer between them is just whitespace-padding, so we assert the
    // visible chrome the user sees.
    // タイトルと認証行はどちらも通常の位置に描画される。間の空行は空白による
    // パディングにすぎないので、ユーザーに見える表示要素（chrome）の存在を確認する。
    // 【補足】サブタイトル機能追加前の見た目を保つ後方互換（back-compat）の確認。
    expect(frame).toContain('>_ Qwen Code');
    expect(frame).toContain('Qwen OAuth');
  });

  it('renders the custom banner title in place of the default brand', () => {
    const { lastFrame } = render(
      <Header {...defaultProps} customBannerTitle="Acme CLI" />,
    );
    expect(lastFrame()).toContain('Acme CLI');
    expect(lastFrame()).not.toContain('>_ Qwen Code');
    // version suffix is still appended
    // バージョン表記はカスタムタイトルでも引き続き付く
    expect(lastFrame()).toContain('v1.0.0');
  });

  // 【補足】以下 4 件: カスタム ASCII アート（small / large の 2 段階）の選択ロジック。
  //   1. large が収まれば large を表示（既定ロゴは出さない）
  //   2. large が収まらなければ small に落とす
  //   3. どちらも収まらなければロゴ列ごと隠す。既定の Qwen ロゴには戻さない
  //      （独自ブランドで配布している利用者の意図＝ホワイトラベルを守るため）
  //   4. カスタムアート未指定なら既定ロゴの経路を通る
  it('renders the custom large tier when it fits', () => {
    const { lastFrame } = render(
      <Header
        {...defaultProps}
        customAsciiArt={{ small: 'SMALL', large: 'LARGE_LOGO' }}
      />,
    );
    expect(lastFrame()).toContain('LARGE_LOGO');
    expect(lastFrame()).not.toContain('██╔═══██╗');
  });

  it('falls back to the small tier when the large one does not fit', () => {
    useTerminalSizeMock.mockReturnValue({ columns: 70, rows: 24 });
    const { lastFrame } = render(
      <Header
        {...defaultProps}
        customAsciiArt={{
          small: 'sm',
          large: 'X'.repeat(60),
        }}
      />,
    );
    expect(lastFrame()).toContain('sm');
    expect(lastFrame()).not.toContain('X'.repeat(60));
  });

  it('hides the logo column when neither custom tier fits — does NOT fall back to the default Qwen logo (preserves white-label intent)', () => {
    const { lastFrame } = render(
      <Header
        {...defaultProps}
        customAsciiArt={{ small: 'X'.repeat(150), large: 'Y'.repeat(150) }}
      />,
    );
    expect(lastFrame()).not.toContain('██╔═══██╗');
    expect(lastFrame()).not.toContain('X'.repeat(150));
    expect(lastFrame()).not.toContain('Y'.repeat(150));
    // Info panel still renders.
    // 情報パネルは引き続き表示される。
    expect(lastFrame()).toContain('Qwen OAuth');
  });

  it('falls back to the default Qwen logo when no custom art was provided at all', () => {
    useTerminalSizeMock.mockReturnValue({ columns: 60, rows: 24 });
    const { lastFrame } = render(<Header {...defaultProps} />);
    // With no customAsciiArt, narrow widths still hide the QWEN logo, but a
    // wide enough terminal would show it — the previous test already covers
    // the wide case. This one just confirms the no-custom-art path doesn't
    // incidentally hide the logo.
    // customAsciiArt がない場合、狭い幅では QWEN ロゴは隠れるが、十分広い端末なら
    // 表示される（広い場合は前のテストで確認済み）。このテストは、カスタムアートなしの
    // 経路が意図せずロゴ（タイトル）を隠してしまわないことだけを確認する。
    expect(lastFrame()).toContain('>_ Qwen Code');
  });
});
