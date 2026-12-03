/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ToolConfirmationMessage（ツール実行前にユーザーへ許可を求める確認ダイアログ）の
// 単体テスト。確認の種類（type）ごとの表示内容を検証する:
//   - 'info'（Web 取得・フック確認）/ 'exec'（シェルコマンド）/ 'edit'（ファイル編集）/
//     'mcp'（MCP ツール）/ 'plan'（プランモード終了）/ 'ask_user_question'（ユーザーへの質問）
// あわせて、端末の高さに収める行数計算、フォルダ信頼（folder trust）による「常に許可」の出し分け、
// 外部エディタ連携、IDE 差分連携、右クリックのコンテキストメニューとのキー入力の取り合いも確認する。
// ink-testing-library で仮想端末に描画し、lastFrame()（最後に描画された画面文字列）を検査、
// stdin.write() でキー入力を擬似送信する。
// 対象: ./ToolConfirmationMessage.tsx。ToolGroupMessage.tsx から確認待ちツールの表示に使われる。
import { describe, it, expect, vi } from 'vitest';
import { EOL } from 'node:os';
import { promises as fsp } from 'node:fs';
import { Box } from 'ink';

// Capture launches of the external editor so the full-plan viewer (#7001)
// can be asserted without spawning a real editor process.
//
// 日本語
// 外部エディタの起動呼び出しを捕捉し、実際のエディタプロセスを起動せずに
// 「プラン全文ビューア」（#7001）の動作を検証できるようにする。
// 【補足】vi.hoisted() で作った値は vi.mock() のファクトリ（ファイル読み込み時に import より先に
// 実行される）から参照できる。通常の const は巻き上げ（hoisting）の順序で未初期化になるため使えない。
const { launchEditorMock, isEditorAvailableMock } = vi.hoisted(() => ({
  launchEditorMock: vi.fn((_filePath: string) => Promise.resolve()),
  // Editor availability probes PATH for a real binary (`command -v code`),
  // so leaving it unstubbed would make these tests depend on whether the
  // host happens to have the configured editor installed. Default to
  // "configured means available" and opt out per test. The detection itself
  // is covered by packages/core/src/utils/editor.test.ts.
  //
  // 日本語
  // エディタが使えるかの判定は PATH 上の実バイナリを調べる（`command -v code`）ため、
  // スタブ化しないとテスト結果が「実行マシンに設定エディタが入っているか」に左右されてしまう。
  // 既定では「設定されていれば使える」とみなし、必要なテストだけ個別に false を返す。
  // 判定ロジックそのものは packages/core/src/utils/editor.test.ts で検証している。
  isEditorAvailableMock: vi.fn((editor: string | undefined) => Boolean(editor)),
}));
// 【補足】useLaunchEditor フックを差し替え、エディタ起動関数として launchEditorMock を返す。
vi.mock('../../hooks/useLaunchEditor.js', () => ({
  useLaunchEditor: () => launchEditorMock,
}));
// 【補足】core の editor モジュールは本物（importOriginal）を使いつつ、isEditorAvailable だけを
// モックに置き換える部分モック。スプレッド `...actual` で残りのエクスポートはそのまま引き継ぐ。
vi.mock('@qwen-code/qwen-code-core/utils/editor.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/editor.js')
    >();
  return {
    ...actual,
    isEditorAvailable: isEditorAvailableMock,
  };
});

import { ToolConfirmationMessage } from './ToolConfirmationMessage.js';
import type {
  ToolCallConfirmationDetails,
  Config,
} from '@qwen-code/qwen-code-core';
import { IdeClient, ToolConfirmationOutcome } from '@qwen-code/qwen-code-core';
import {
  renderWithProviders,
  withProviders,
} from '../../../test-utils/render.js';
import type { LoadedSettings } from '../../../config/settings.js';
import { render } from 'ink-testing-library';
import { act, useEffect } from 'react';
import { useKeypressContext } from '../../contexts/KeypressContext.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { ContextMenuOverlay } from '../../context-menu/ContextMenuOverlay.js';
import {
  ContextMenuProvider,
  useContextMenu,
  type ContextMenuContextValue,
} from '../../context-menu/ContextMenuContext.js';

describe('ToolConfirmationMessage', () => {
  // The tree is wrapped in the real ContextMenuProvider (as DefaultAppLayout
  // does) and `MenuProbe` captures its API so a case can open the menu the way
  // ContentMouseController does on a right-click.
  //
  // 日本語
  // ツリーは本物の ContextMenuProvider で包まれ（DefaultAppLayout と同じ構成）、`MenuProbe` が
  // その API を取り出す。これにより、ContentMouseController が右クリック時に行うのと同じ方法で
  // テストケースからメニューを開ける。
  let menuApi: ContextMenuContextValue | null = null;
  const MenuProbe = () => {
    menuApi = useContextMenu();
    return null;
  };

  // 【補足】共通の Config モック。信頼済みフォルダ（isTrustedFolder=true）かつ IDE モード OFF。
  // `as unknown as Config` は型だけを強制する書き方で、必要なメソッドしか実装していない。
  const mockConfig = {
    isTrustedFolder: () => true,
    getIdeMode: () => false,
  } as unknown as Config;

  // 【補足】Web 取得（info）確認で、プロンプトと取得 URL が同じなら「URLs to fetch:」を重複表示しないこと。
  it('should not display urls if prompt and url are the same', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'info',
      title: 'Confirm Web Fetch',
      prompt: 'https://example.com',
      urls: ['https://example.com'],
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    expect(lastFrame()).not.toContain('URLs to fetch:');
  });

  // 【補足】プロンプトと実際の取得先 URL が異なる場合（例: GitHub の blob URL → raw URL へ変換）は、
  // ユーザーが本当のアクセス先を確認できるよう URL 一覧を表示すること。
  it('should display urls if prompt and url are different', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'info',
      title: 'Confirm Web Fetch',
      prompt:
        'fetch https://github.com/google/gemini-react/blob/main/README.md',
      urls: [
        'https://raw.githubusercontent.com/google/gemini-react/main/README.md',
      ],
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    expect(lastFrame()).toContain('URLs to fetch:');
    expect(lastFrame()).toContain(
      '- https://raw.githubusercontent.com/google/gemini-react/main/README.md',
    );
  });

  // 【補足】renderPromptAsPlainText（Markdown 解釈せずそのまま表示）の場合でも URL 一覧が消えないこと。
  it('preserves urls when the prompt is rendered as plain text', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'info',
      title: 'Hook confirmation',
      prompt: 'Review the literal target',
      urls: ['https://example.com/target'],
      renderPromptAsPlainText: true,
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    expect(lastFrame()).toContain('Review the literal target');
    expect(lastFrame()).toContain('URLs to fetch:');
    expect(lastFrame()).toContain('- https://example.com/target');
  });

  // 【補足】プレーンテキスト指定のプロンプトでは Markdown やリンク記法を解釈しないこと。
  // 例えば [visible](https://hidden...) をリンクとして描画すると、見た目と実際の URL が食い違い、
  // ユーザーが何を承認しているか誤認する恐れがある（セキュリティ上の理由）。
  // '\u001b]8;;' は端末のハイパーリンク（OSC 8）エスケープシーケンスで、これが出ていないことを確認する。
  it('renders plain-text info prompts without interpreting Markdown or links', () => {
    const prompt =
      'Save "[visible](https://hidden.example/target) **bold** `code` <u>under</u>"';
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'info',
      title: 'Hook confirmation',
      prompt,
      renderPromptAsPlainText: true,
      hideAlwaysAllow: true,
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={160}
      />,
    );

    expect(lastFrame()).toContain(prompt);
    expect(lastFrame()).not.toContain('\u001b]8;;');
  });

  // 【補足】短い複数行のプレーンテキストプロンプトは、狭い高さ（10 行）でも全行が欠けずに表示されること。
  it('renders every line of a short multiline plain-text info prompt', () => {
    const prompt =
      'Save this exact content to the bound Mem0 repository memory?\n"LINK [visible label](https://hidden.example/secret-target) BOLD **bold-value** CODE `code-value` UNDER <u>under-value</u>"';
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'info',
      title: 'Hook confirmation',
      prompt,
      renderPromptAsPlainText: true,
      hideAlwaysAllow: true,
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={10}
        contentWidth={98}
      />,
    );

    expect(lastFrame()).toContain(
      'Save this exact content to the bound Mem0 repository memory?',
    );
    expect(lastFrame()).toContain(
      '"LINK [visible label](https://hidden.example/secret-target) BOLD **bold-value** CODE',
    );
    expect(lastFrame()).toContain('`code-value` UNDER <u>under-value</u>"');
  });

  // 【補足】高さが足りない場合は先頭（PROMPT_TOP）を残して末尾を省略し、「last N lines hidden」と
  // 省略を明示すること。黙って切り捨てるとユーザーが承認内容の一部を見落とす。
  it('marks overflow in constrained plain-text info prompts', () => {
    const prompt = `Confirm exact content:\n${JSON.stringify(
      [
        'PROMPT_TOP',
        ...Array.from({ length: 80 }, (_, index) => `line-${index}`),
        'PROMPT_TAIL',
      ].join('\n'),
    )}`;
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'info',
      title: 'Hook confirmation',
      prompt,
      renderPromptAsPlainText: true,
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={12}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('PROMPT_TOP');
    expect(frame).toMatch(/last \d+ lines hidden/);
    expect(frame).not.toContain('PROMPT_TAIL');
  });

  // 【補足】availableTerminalHeight を渡さない（高さ制約なし）場合は全文を表示し、省略表示が出ないこと。
  it('renders the complete plain-text info prompt when unconstrained', () => {
    const prompt = `Confirm exact content:\n${JSON.stringify(
      [
        'PROMPT_TOP',
        ...Array.from({ length: 80 }, (_, index) => `line-${index}`),
        'PROMPT_TAIL',
      ].join('\n'),
    )}`;
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'info',
      title: 'Hook confirmation',
      prompt,
      renderPromptAsPlainText: true,
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('PROMPT_TOP');
    expect(frame).toContain('PROMPT_TAIL');
    expect(frame).not.toContain('lines hidden');
  });

  // Regression coverage for issue #4093: exec confirmations carry a
  // user-facing warning for command substitution. Previously such
  // commands were hard-denied at L4 with an opaque "denied by
  // permission rules" message; we now ask for confirmation and surface
  // the substitution clearly.
  //
  // 日本語
  // issue #4093 の回帰テスト: exec（シェルコマンド）確認には、コマンド置換（command substitution）に関する
  // ユーザー向け警告が付く。以前はこうしたコマンドが L4 で「denied by permission rules」という分かりにくい
  // メッセージとともに一律拒否されていた。現在は確認を求め、置換が含まれることを明示する。
  // 【注意: 実装との差異】直下の it.each は「コマンド文字列が幅に関係なく 1 文字も欠けずに表示されること」を
  // 検証しており、この #4093 の説明に対応するのは少し下の 'renders warnings on exec confirmations when provided' である。
  // 【補足】直下の it.each: 幅 40/70 × 通常/コンパクト表示の 4 通りで、長い 1 行コマンドが折り返されても
  // 全文字が表示される（空白を除いて元のコマンドと一致する）ことを確認する。
  // `as const` は配列をタプル（読み取り専用・要素ごとの型）として推論させ、width/compactMode の型を確定させる。
  it.each([
    [40, false],
    [70, false],
    [40, true],
    [70, true],
  ] as const)(
    'preserves every exec command character at width %i (compact=%s)',
    (width, compactMode) => {
      const payload = Array.from(
        { length: 20 },
        (_, index) => `cmd${index.toString(16).padStart(2, '0')}-`,
      ).join('');
      const command = `printf 'BEGIN_${payload}_END'`;
      const question = compactMode
        ? 'Do you want to proceed?'
        : "Allow execution of: 'printf'?";
      const view = renderWithProviders(
        <Box width={width}>
          <ToolConfirmationMessage
            confirmationDetails={{
              type: 'exec',
              title: 'Confirm Shell Command',
              command,
              rootCommand: 'printf',
              onConfirm: vi.fn(),
            }}
            config={mockConfig}
            availableTerminalHeight={40}
            contentWidth={width}
            compactMode={compactMode}
          />
        </Box>,
      );
      try {
        const lines = (view.lastFrame() ?? '').split(/\r?\n/u);
        const start = lines.findIndex((line) =>
          line.trimStart().startsWith('printf'),
        );
        const end = lines.findIndex((line) => line.includes(question));
        expect(start).toBeGreaterThanOrEqual(0);
        expect(end).toBeGreaterThan(start);
        const body = lines.slice(start, end).join('').replace(/\s/gu, '');
        expect(body).toBe(command.replace(/\s/gu, ''));
        expect(view.lastFrame()).not.toContain('lines hidden');
        expect(view.lastFrame()).toContain('Yes, allow once');
      } finally {
        view.unmount();
      }
    },
  );

  // 【補足】exec 確認に warnings が渡されたら、その警告（ここではコマンド置換）を表示すること。
  it('renders warnings on exec confirmations when provided', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'python3 -c "print($(echo hello))"',
      rootCommand: 'python3',
      warnings: [
        'Contains command substitution ($(...), backticks, <(...), or >(...)).',
      ],
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('command substitution');
  });

  // 【補足】warnings が無ければ警告領域自体を出さないこと（不要な行で高さを消費しない）。
  it('omits the warning region when no warnings are provided on exec confirmations', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'echo hello',
      rootCommand: 'echo',
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    expect(lastFrame() ?? '').not.toContain('command substitution');
  });

  // 【補足】Auto Mode（分類器 classifier がツール実行の安全性を自動判定するモード）で分類器が使えなかった
  // 場合のフォールバック表示を検証する。案内メッセージと「Default Mode に切り替えて 1 回許可」の選択肢が出て、
  // 「常に許可」は出ないこと。さらに ↓キー（'\x1b[B'）→ Enter（'\r'）で 2 番目の選択肢を選ぶと
  // onConfirm が ProceedOnceAndSwitchToDefault で呼ばれることを確認する。
  it('renders classifier fallback guidance and the Default Mode option', async () => {
    const onConfirm = vi.fn();
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'touch /tmp/marker',
      rootCommand: 'touch',
      hideAlwaysAllow: true,
      autoModeFallback: {
        reason: 'classifier_unavailable',
        message:
          "Auto Mode couldn't classify this action. Switching to Default Mode is recommended.",
      },
      onConfirm,
    };

    const { lastFrame, stdin } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={12}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain("Auto Mode couldn't classify this action");
    expect(frame).toContain(
      'Switch to Default Mode and allow once (recommended)',
    );
    expect(frame).not.toContain('Always allow');

    stdin.write('\x1b[B');
    stdin.write('\r');
    await vi.waitFor(() =>
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
      ),
    );
  });

  // 【補足】以前ブロックされたのと同じ操作の再試行（classifier_blocked_retry）では、案内は出すが
  // モード切替の選択肢は出さないこと（分類器は動いており、切替を勧める理由がないため）。
  it('renders blocked retry guidance without offering a mode switch', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'touch /tmp/marker',
      rootCommand: 'touch',
      hideAlwaysAllow: true,
      autoModeFallback: {
        reason: 'classifier_blocked_retry',
        message: 'This exact action was previously blocked.',
      },
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={12}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('This exact action was previously blocked.');
    expect(frame).toContain('Yes, allow once');
    expect(frame).not.toContain('Switch to Default Mode');
    expect(frame).not.toContain('Always allow');
  });

  // 【補足】分類器が連続して判定できなかった（consecutive_unavailable）場合はモード切替を勧めること。
  it('offers a mode switch after consecutive classifier failures', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'touch /tmp/marker',
      rootCommand: 'touch',
      hideAlwaysAllow: true,
      autoModeFallback: {
        reason: 'consecutive_unavailable',
        message: 'Auto Mode could not classify consecutive actions.',
      },
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={12}
        contentWidth={80}
      />,
    );

    expect(lastFrame() ?? '').toContain(
      'Switch to Default Mode and allow once (recommended)',
    );
  });

  // Regression coverage for the round-1 review on PR #4386 (PR #4386 round-2
  // self-review SR-1): the warnings block sits outside the MaxSizedBox
  // cap, so its footprint has to be reserved from `bodyContentHeight`
  // up-front; otherwise the options list can be pushed off-screen on
  // small terminals. The original round-1 test used a single-line
  // command, which made the `MaxSizedBox` clamp `min(content_lines,
  // maxHeight)` reduce to `min(1, X) = 1` regardless of the
  // reservation — i.e. the test was vacuous. Replaced here with a
  // multi-line command so the clamp is actually exercised, and the
  // assertion checks for the `... N lines hidden ...` truncation
  // footer that MaxSizedBox emits ONLY when its cap is active. Without
  // the warnings reservation, the cap is loose enough that the whole
  // command fits and the footer never appears.
  //
  // 日本語
  // PR #4386 のレビュー第 1 ラウンド指摘（第 2 ラウンドのセルフレビュー SR-1）に対する回帰テスト:
  // 警告ブロックは MaxSizedBox の上限の外側に置かれるため、その占有行数を前もって
  // `bodyContentHeight` から差し引いておく必要がある。そうしないと小さな端末で選択肢一覧が画面外に
  // 押し出されてしまう。第 1 ラウンドの元のテストは 1 行コマンドを使っていたため、MaxSizedBox の
  // `min(内容行数, maxHeight)` が差し引きの有無に関係なく `min(1, X) = 1` になり、検証として無意味
  // （vacuous）だった。ここでは複数行コマンドに置き換えて実際に上限が効くようにし、MaxSizedBox が
  // 上限発動時に「だけ」出す `... N lines hidden ...` の省略フッターの有無で判定する。
  // 警告分の差し引きが無ければ上限が緩くなり、コマンド全体が収まってフッターは出ない。
  it('clamps the multi-line command body to make room for the warning on a tight compactMode layout', () => {
    // Four-line command: forces MaxSizedBox to clamp once the warnings
    // footprint is reserved. With the reservation: cap is tight enough
    // that the body is truncated and shows a "... N lines hidden ..."
    // footer. Without it: the whole 4-line command renders and the
    // footer is absent.
    //
    // 日本語
    // 4 行のコマンド: 警告の占有分を差し引いた時点で MaxSizedBox に切り詰めを強制する。
    // 差し引きあり: 上限が十分に厳しく、本文が切り詰められて「... N lines hidden ...」フッターが出る。
    // 差し引きなし: 4 行すべてが描画され、フッターは出ない。
    const command = [
      'cmd-line-1',
      'cmd-line-2',
      'cmd-line-3',
      'cmd-line-4',
    ].join('\n');
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command,
      rootCommand: 'cmd-line-1',
      warnings: [
        'Contains command substitution ($(...), backticks, <(...), or >(...)).',
      ],
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={10}
        contentWidth={80}
        compactMode={true}
      />,
    );

    const frame = lastFrame() ?? '';
    // MaxSizedBox emits this footer when it clamps; its presence proves
    // the reservation actually narrowed the body cap below the command
    // height. Without `bodyContentHeight -= warningsHeight`, the cap is
    // loose and the footer doesn't appear.
    // 日本語: MaxSizedBox は切り詰めたときにこのフッターを出す。フッターがあることは、差し引きによって
    // 本文の上限が実際にコマンドの高さより小さくなったことの証明になる。
    // `bodyContentHeight -= warningsHeight` が無いと上限が緩く、フッターは出ない。
    expect(frame).toMatch(/lines hidden/);
    // Warning + all three compactMode options must still be on-screen. （警告と compactMode の 3 つの選択肢がすべて画面内に残っていること）
    expect(frame).toContain('command substitution');
    expect(frame).toContain('Yes, allow once');
    expect(frame).toContain('Allow always');
    expect(frame).toContain('No');
  });

  // 【補足】plan 確認（プランモード終了時）では、プラン本文を Markdown として描画し、
  // 「自動承認で進める / 手動承認で進める / プランを続ける」の 3 択を表示すること。
  // EOL（OS の改行コード）に置き換えて Windows の CRLF でも正しく描画されることを兼ねて確かめている。
  it('should render plan confirmation with markdown plan content', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'plan',
      title: 'Would you like to proceed?',
      plan: '# Implementation Plan\n- Step one\n- Step two'.replace(/\n/g, EOL),
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    expect(lastFrame()).toContain('Yes, and auto-accept edits');
    expect(lastFrame()).toContain('Yes, and manually approve edits');
    expect(lastFrame()).toContain('No, keep planning');
    expect(lastFrame()).toContain('Implementation Plan');
    expect(lastFrame()).toContain('Step one');
  });

  // 【補足】プラン全文ビューア（#7001）: 画面に収まらない長いプランを `o` キーで外部エディタに開いて全文を
  // 読めるようにする機能。60 ステップのプランを用意して画面上では切り詰められる状況を作る。
  describe('full-plan viewer (#7001)', () => {
    const plan = [
      '# Big Plan',
      ...Array.from({ length: 60 }, (_, i) => `- Step ${i + 1}`),
    ].join('\n');

    const planDetails = (onConfirm = vi.fn()): ToolCallConfirmationDetails => ({
      type: 'plan',
      title: 'Would you like to proceed?',
      plan,
      onConfirm,
    });

    // 【補足】plan 確認では「o でエディタに全文を開く」ヒントが表示されること。
    it('shows the open-in-editor hint on plan confirmations', () => {
      launchEditorMock.mockClear();
      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={planDetails()}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
      );
      expect(lastFrame()).toContain('o open full plan in editor');
    });

    // 【補足】`o` を押すと、(1) プラン全文を一時ファイルに書き出し、(2) そのパスでエディタを起動し、
    // (3) 確認自体（onConfirm）は呼ばない、ことを検証する。launchEditorMock.mock.calls[0]![0] は
    // 1 回目の呼び出しの第 1 引数（ファイルパス）。`!` は「null/undefined でない」と型に伝える非 null 断言。
    it('`o` writes the FULL plan to a temp file and opens the editor without confirming', async () => {
      launchEditorMock.mockClear();
      const onConfirm = vi.fn();
      const { stdin } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={planDetails(onConfirm)}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
      );

      stdin.write('o');
      await vi.waitFor(() => expect(launchEditorMock).toHaveBeenCalledTimes(1));

      const openedPath = launchEditorMock.mock.calls[0]![0];
      // The staged file must contain the COMPLETE plan, not the truncated view. （書き出したファイルには、切り詰め表示ではなくプランの完全な全文が入っていること）
      expect(await fsp.readFile(openedPath, 'utf-8')).toBe(plan);
      // Viewing the plan must not resolve the confirmation either way. （プランを閲覧しただけで、承認・拒否どちらにも確定してはならない）
      expect(onConfirm).not.toHaveBeenCalled();
    });

    // 【補足】Ctrl+O は別機能（詳細表示の切り替え）に使われるため、エディタを開くキーと混同しないこと。
    // 「起こらないこと」の検証なので、50ms 待ってから呼ばれていないことを確認する。
    it('Ctrl+O does not open the editor', async () => {
      launchEditorMock.mockClear();
      const { stdin } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={planDetails()}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
      );
      stdin.write('\x0f'); // Ctrl+O （Ctrl+O の制御コード）
      await new Promise((r) => setTimeout(r, 50));
      expect(launchEditorMock).not.toHaveBeenCalled();
    });

    // 【補足】plan 以外の確認では `o` は何もしない（ヒントも出さない）こと。
    it('`o` is inert for non-plan confirmations', async () => {
      launchEditorMock.mockClear();
      const confirmationDetails: ToolCallConfirmationDetails = {
        type: 'info',
        title: 'Confirm Web Fetch',
        prompt: 'https://example.com',
        urls: ['https://example.com'],
        onConfirm: vi.fn(),
      };
      const { stdin, lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={confirmationDetails}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
      );
      expect(lastFrame()).not.toContain('o open full plan in editor');
      stdin.write('o');
      await new Promise((r) => setTimeout(r, 50));
      expect(launchEditorMock).not.toHaveBeenCalled();
    });
  });

  // 【補足】フォルダ信頼（folder trust）: 信頼されていないフォルダでは「常に許可（allow always）」のような
  // 恒久的な許可を出させない、というセキュリティ上の制約を検証する。
  describe('with folder trust', () => {
    const editConfirmationDetails: ToolCallConfirmationDetails = {
      type: 'edit',
      title: 'Confirm Edit',
      fileName: 'test.txt',
      filePath: '/test.txt',
      fileDiff: '...diff...',
      originalContent: 'a',
      newContent: 'b',
      onConfirm: vi.fn(),
    };

    const execConfirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Execution',
      command: 'echo "hello"',
      rootCommand: 'echo',
      onConfirm: vi.fn(),
    };

    const infoConfirmationDetails: ToolCallConfirmationDetails = {
      type: 'info',
      title: 'Confirm Web Fetch',
      prompt: 'https://example.com',
      urls: ['https://example.com'],
      onConfirm: vi.fn(),
    };

    const mcpConfirmationDetails: ToolCallConfirmationDetails = {
      type: 'mcp',
      title: 'Confirm MCP Tool',
      serverName: 'test-server',
      toolName: 'test-tool',
      toolDisplayName: 'Test Tool',
      onConfirm: vi.fn(),
    };

    // 【補足】describe.each で edit / exec / info / mcp の 4 種類に同じテストを適用する。
    // 種類ごとに「常に許可」の文言が違うため、alwaysAllowText として期待文字列を渡している。
    // '$description' はテーブルの description プロパティでテスト名を埋める書式。
    describe.each([
      {
        description: 'for edit confirmations',
        details: editConfirmationDetails,
        alwaysAllowText: 'Yes, allow always',
      },
      {
        description: 'for exec confirmations',
        details: execConfirmationDetails,
        alwaysAllowText: 'Always allow in this project',
      },
      {
        description: 'for info confirmations',
        details: infoConfirmationDetails,
        alwaysAllowText: 'Always allow in this project',
      },
      {
        description: 'for mcp confirmations',
        details: mcpConfirmationDetails,
        alwaysAllowText: 'Always allow in this project',
      },
    ])('$description', ({ details, alwaysAllowText }) => {
      it('should show "allow always" when folder is trusted', () => {
        const mockConfig = {
          isTrustedFolder: () => true,
          getIdeMode: () => false,
        } as unknown as Config;

        const { lastFrame } = renderWithProviders(
          <ToolConfirmationMessage
            confirmationDetails={details}
            config={mockConfig}
            availableTerminalHeight={30}
            contentWidth={80}
          />,
        );

        expect(lastFrame()).toContain(alwaysAllowText);
      });

      it('should NOT show "allow always" when folder is untrusted', () => {
        const mockConfig = {
          isTrustedFolder: () => false,
          getIdeMode: () => false,
        } as unknown as Config;

        const { lastFrame } = renderWithProviders(
          <ToolConfirmationMessage
            confirmationDetails={details}
            config={mockConfig}
            availableTerminalHeight={30}
            contentWidth={80}
          />,
        );

        expect(lastFrame()).not.toContain(alwaysAllowText);
      });
    });

    // 【補足】フォルダ信頼のチェックが漏れやすい入口（コンパクト表示、プラン終了）でも、
    // 信頼の判定が正しく効いていることを確認するテスト群。
    describe('unguarded entrances', () => {
      const infoDetails = (
        onConfirm: ToolCallConfirmationDetails['onConfirm'] = vi.fn(),
      ): ToolCallConfirmationDetails => ({
        type: 'info',
        title: 'Confirm Web Fetch',
        prompt: 'https://example.com',
        urls: ['https://example.com'],
        onConfirm,
      });

      const planDetails = (
        onConfirm: ToolCallConfirmationDetails['onConfirm'] = vi.fn(),
      ): ToolCallConfirmationDetails => ({
        type: 'plan',
        title: 'Would you like to proceed?',
        plan: '# Plan\n- Step 1',
        onConfirm,
      });

      // 【補足】信頼状態・確認内容・コンパクト表示の有無を指定して描画するヘルパー。
      const renderWith = (
        trusted: boolean,
        details: ToolCallConfirmationDetails,
        compactMode = false,
      ) => {
        const config = {
          isTrustedFolder: () => trusted,
          getIdeMode: () => false,
        } as unknown as Config;
        return renderWithProviders(
          <ToolConfirmationMessage
            confirmationDetails={details}
            config={config}
            availableTerminalHeight={30}
            contentWidth={80}
            compactMode={compactMode}
          />,
        );
      };

      // 【補足】コンパクト表示でも、「Allow always」は信頼済みフォルダのときだけ出ること。
      it('compactMode offers "Allow always" only in a trusted folder', () => {
        expect(renderWith(true, infoDetails(), true).lastFrame()).toContain(
          'Allow always',
        );
        const untrusted = renderWith(false, infoDetails(), true).lastFrame();
        expect(untrusted).toContain('Yes, allow once');
        expect(untrusted).not.toContain('Allow always');
      });

      // 【補足】プラン終了時の「編集を自動承認」は、信頼されていないフォルダでは出さないこと。
      it('plan exit offers auto-accept only in a trusted folder', () => {
        expect(renderWith(true, planDetails()).lastFrame()).toContain(
          'Yes, and auto-accept edits',
        );
        const untrusted = renderWith(false, planDetails()).lastFrame();
        // Both remaining exits must survive: the gate admits DEFAULT and PLAN. （残る 2 つの出口は残っていること: ゲートは DEFAULT と PLAN モードを許可する）
        expect(untrusted).toContain('Yes, and manually approve edits');
        expect(untrusted).toContain('restore previous mode');
        expect(untrusted).not.toContain('Yes, and auto-accept edits');
      });

      it('subscribes to the promise onConfirm returns instead of letting it float', async () => {
        // A floating rejection reaches the process-level handler (llm.tsx) and
        // shows a "file a bug report" banner over a correctly-refused action,
        // so the call site must consume what onConfirm returns. Asserted via a
        // thenable: `Promise.resolve(x).catch(...)` subscribes through `then`,
        // a bare `onConfirm(outcome)` statement never does.
        //
        // 日本語
        // 浮いた（誰も受け取らない）Promise の reject はプロセス全体のハンドラ（llm.tsx）まで届き、
        // 正しく拒否された操作なのに「バグ報告してください」というバナーを出してしまう。そのため呼び出し側は
        // onConfirm の戻り値を必ず受け取る必要がある。thenable（then メソッドを持つオブジェクト）で検証する:
        // `Promise.resolve(x).catch(...)` は `then` 経由で購読するが、単なる `onConfirm(outcome)` 文は購読しない。
        // 【補足】つまり then が呼ばれた＝戻り値の Promise を購読している、と判定できる。
        const then = vi.fn();
        const thenable = { then } as unknown as Promise<void>;
        const onConfirm = vi.fn(() => thenable);
        const { stdin } = renderWith(true, infoDetails(onConfirm));

        stdin.write('\r');

        await vi.waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
        expect(then).toHaveBeenCalled();
      });
    });
  });

  // 【補足】edit 確認で「外部エディタで修正する（Modify with external editor）」選択肢を出す条件を検証する。
  // 出す条件: 設定 general.preferredEditor がある・そのエディタが使える・hideModify でない・コンパクト表示でない。
  // isEditorAvailable は外部コマンドを実行する重い処理なので、不要な場面で呼ばないことも確認する。
  describe('external editor option', () => {
    const editConfirmationDetails: ToolCallConfirmationDetails = {
      type: 'edit',
      title: 'Confirm Edit',
      fileName: 'test.txt',
      filePath: '/test.txt',
      fileDiff: '...diff...',
      originalContent: 'a',
      newContent: 'b',
      onConfirm: vi.fn(),
    };
    const execConfirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Execution',
      command: 'echo hello',
      rootCommand: 'echo',
      onConfirm: vi.fn(),
    };
    // 【補足】ユーザー設定で優先エディタに vscode を指定した状態の LoadedSettings。
    const preferredEditorSettings = {
      merged: { general: { preferredEditor: 'vscode' } },
    } as unknown as LoadedSettings;

    // 【補足】優先エディタが設定され使用可能なら選択肢を表示し、判定は設定値 'vscode' で行われること。
    it('should show "Modify with external editor" when preferredEditor is set', () => {
      const mockConfig = {
        isTrustedFolder: () => true,
        getIdeMode: () => false,
      } as unknown as Config;
      isEditorAvailableMock.mockClear();

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={editConfirmationDetails}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
        { settings: preferredEditorSettings },
      );

      expect(lastFrame()).toContain('Modify with external editor');
      expect(isEditorAvailableMock).toHaveBeenCalledWith('vscode');
    });

    // 【補足】ダイアログの表示中に再描画されても、エディタの可用性チェックは 1 回だけであること。
    it('probes editor availability once for the dialog lifetime', () => {
      isEditorAvailableMock.mockClear();

      const component = (height: number) => (
        <ToolConfirmationMessage
          confirmationDetails={editConfirmationDetails}
          config={mockConfig}
          availableTerminalHeight={height}
          contentWidth={80}
        />
      );
      const { lastFrame, rerender } = renderWithProviders(component(30), {
        settings: preferredEditorSettings,
      });

      expect(lastFrame()).toContain('Modify with external editor');
      expect(isEditorAvailableMock).toHaveBeenCalledTimes(1);

      // A terminal resize re-renders the dialog; the availability probe shells
      // out, so it must not run again.
      // 日本語: 端末のリサイズでダイアログは再描画されるが、可用性チェックは外部コマンドを実行するので
      // 再実行してはならない。【補足】rerender で高さを 30→31 に変えてリサイズを再現している。
      rerender(
        withProviders(component(31), { settings: preferredEditorSettings }),
      );

      expect(lastFrame()).toContain('Modify with external editor');
      expect(isEditorAvailableMock).toHaveBeenCalledTimes(1);
    });

    // #10745: the option was offered whenever `preferredEditor` was merely
    // set, so picking it tried to launch a binary that is not installed and
    // the modify flow failed. Offer it only when the editor is available.
    //
    // 日本語
    // #10745: 以前は `preferredEditor` が設定されているだけでこの選択肢を出していたため、選ぶと
    // インストールされていないバイナリを起動しようとして修正フローが失敗した。
    // エディタが使える場合にのみ選択肢を出す。
    // 【補足】mockReturnValueOnce(false) で、この 1 回の判定だけ「使えない」と返させる。
    it('should NOT show "Modify with external editor" when the configured editor is unavailable', () => {
      const mockConfig = {
        isTrustedFolder: () => true,
        getIdeMode: () => false,
      } as unknown as Config;
      isEditorAvailableMock.mockClear();
      isEditorAvailableMock.mockReturnValueOnce(false);

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={editConfirmationDetails}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
        { settings: preferredEditorSettings },
      );

      expect(lastFrame()).toContain('Yes, allow once');
      expect(lastFrame()).not.toContain('Modify with external editor');
    });

    // 【補足】優先エディタ未設定なら、可用性チェック自体を行わず選択肢も出さないこと。
    it('should NOT show "Modify with external editor" when preferredEditor is not set', () => {
      const mockConfig = {
        isTrustedFolder: () => true,
        getIdeMode: () => false,
      } as unknown as Config;
      isEditorAvailableMock.mockClear();

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={editConfirmationDetails}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
        {
          settings: {
            merged: { general: {} },
          } as unknown as LoadedSettings,
        },
      );

      expect(isEditorAvailableMock).not.toHaveBeenCalled();
      expect(lastFrame()).not.toContain('Modify with external editor');
    });

    // 【補足】確認側が hideModify: true を指定した場合（修正を許さないツール）も出さず、チェックもしないこと。
    it('should NOT show "Modify with external editor" when hideModify is true', () => {
      const mockConfig = {
        isTrustedFolder: () => true,
        getIdeMode: () => false,
      } as unknown as Config;
      isEditorAvailableMock.mockClear();

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={{ ...editConfirmationDetails, hideModify: true }}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
        { settings: preferredEditorSettings },
      );

      expect(isEditorAvailableMock).not.toHaveBeenCalled();
      expect(lastFrame()).not.toContain('Modify with external editor');
    });

    // 【補足】コンパクト表示では修正の選択肢を出さないため、可用性チェックもしないこと。
    it('should NOT probe editor availability in compactMode', () => {
      isEditorAvailableMock.mockClear();

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={editConfirmationDetails}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
          compactMode={true}
        />,
        { settings: preferredEditorSettings },
      );

      expect(lastFrame()).toContain('Yes, allow once');
      expect(isEditorAvailableMock).not.toHaveBeenCalled();
      expect(lastFrame()).not.toContain('Modify with external editor');
    });

    // 【補足】edit 以外（ここでは exec）の確認ではエディタは関係ないので、チェックしないこと。
    it('should NOT probe editor availability for a non-edit confirmation', () => {
      isEditorAvailableMock.mockClear();

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={execConfirmationDetails}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
        { settings: preferredEditorSettings },
      );

      expect(lastFrame()).toContain('Yes, allow once');
      expect(isEditorAvailableMock).not.toHaveBeenCalled();
    });

    // 【補足】ここから下は edit 確認の高さ計算に関するテスト群。いずれも「端末の高さ以内に収まる」ことと
    // 「警告と選択肢（承認ボタン）が画面から消えない」ことを確認する。
    // このテスト: 小さな端末（高さ 10, 幅 50）でも edit の警告が表示され、hideAlwaysAllow が効くこと。
    it('renders edit warnings and honors hideAlwaysAllow on small terminals', () => {
      const mockConfig = {
        isTrustedFolder: () => true,
        getIdeMode: () => false,
      } as unknown as Config;
      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={{
            ...editConfirmationDetails,
            hideAlwaysAllow: true,
            warnings: [
              'Unknown shell safety',
              'Exact shell command: sed -i s/a/b/ test.txt',
            ],
          }}
          config={mockConfig}
          availableTerminalHeight={10}
          contentWidth={50}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame).toContain('Unknown shell safety');
      expect(frame).toContain('Exact shell command');
      expect(frame).toContain('Yes, allow once');
      expect(frame).not.toContain('Yes, allow always');
    });

    // 【補足】警告の高さを、枠線やパディングを除いた実際の描画幅（inner width）で計算していること。
    // 44 文字は幅 50 では外枠込みだと折り返し境界付近になるため、幅の見積もり誤りを検出できる。
    // frame.split(EOL).length で描画行数を数え、availableTerminalHeight 以下であることを確認する。
    it('budgets edit warnings using their rendered inner width', () => {
      const availableTerminalHeight = 11;
      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={{
            ...editConfirmationDetails,
            fileDiff: '@@ -1 +1 @@\n-a\n+b',
            hideAlwaysAllow: true,
            hideModify: true,
            warnings: ['x'.repeat(44)],
          }}
          config={mockConfig}
          availableTerminalHeight={availableTerminalHeight}
          contentWidth={50}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame.split(EOL).length).toBeLessThanOrEqual(
        availableTerminalHeight,
      );
      expect(frame).toContain('x'.repeat(44));
      expect(frame).toContain('Apply this change?');
      expect(frame).toContain('Yes, allow once');
    });

    // 【補足】警告内の複数行コマンドは改行を「↵」で表した 1 行表示（'printf a ↵'）になり、高さ予算内に収まること。
    it('keeps a multiline exact command visible within the body budget', () => {
      const availableTerminalHeight = 11;
      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={{
            ...editConfirmationDetails,
            fileDiff: '@@ -1 +1 @@\n-a\n+b',
            hideAlwaysAllow: true,
            hideModify: true,
            warnings: [
              'Plan mode could not determine whether this command is read-only.',
              'Exact shell command: `printf a\nprintf b`',
            ],
          }}
          config={mockConfig}
          availableTerminalHeight={availableTerminalHeight}
          contentWidth={50}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame.split(EOL).length).toBeLessThanOrEqual(
        availableTerminalHeight,
      );
      expect(frame).toContain('Plan mode could not determine');
      expect(frame).toContain('Exact shell command');
      expect(frame).toContain('printf a ↵');
      expect(frame).toContain('Apply this change?');
      expect(frame).toContain('Yes, allow once');
    });

    // 【補足】コンパクト表示で、警告がちょうど折り返し境界（46 文字）にある場合でも高さを正しく見積もること。
    it('budgets compact edit warnings at the wrapping boundary', () => {
      const availableTerminalHeight = 9;
      const { lastFrame } = renderWithProviders(
        <Box width={50}>
          <ToolConfirmationMessage
            confirmationDetails={{
              ...editConfirmationDetails,
              fileDiff: '@@ -1 +1 @@\n-a\n+b',
              hideAlwaysAllow: true,
              hideModify: true,
              warnings: ['x'.repeat(46), 'y'.repeat(46)],
            }}
            config={mockConfig}
            availableTerminalHeight={availableTerminalHeight}
            contentWidth={50}
            compactMode={true}
          />
        </Box>,
      );

      const frame = lastFrame() ?? '';
      expect(frame.split(EOL).length).toBeLessThanOrEqual(
        availableTerminalHeight,
      );
      expect(frame).toContain('x'.repeat(46));
      expect(frame).toContain('y'.repeat(46));
      expect(frame).toContain('Apply this change?');
      expect(frame).toContain('Yes, allow once');
    });

    // 【補足】高さ 5 行という極端に小さい端末でも、警告・質問文・選択肢が高さ内に収まること。
    it('keeps one-line compact bodies within the terminal height', () => {
      const availableTerminalHeight = 5;
      const { lastFrame } = renderWithProviders(
        <Box width={50}>
          <ToolConfirmationMessage
            confirmationDetails={{
              ...editConfirmationDetails,
              fileDiff: '@@ -1 +1 @@\n-a\n+b',
              hideAlwaysAllow: true,
              hideModify: true,
              warnings: [
                'Plan mode could not determine whether this command is read-only.',
                'Exact shell command: `printf a\nprintf b`',
              ],
            }}
            config={mockConfig}
            availableTerminalHeight={availableTerminalHeight}
            contentWidth={50}
            compactMode={true}
          />
        </Box>,
      );

      const frame = lastFrame() ?? '';
      expect(frame.split(EOL).length).toBeLessThanOrEqual(
        availableTerminalHeight,
      );
      expect(frame).toContain('Exact shell command');
      expect(frame).toContain('Apply this change?');
      expect(frame).toContain('Yes, allow once');
      expect(frame).toContain('No');
    });

    // 【補足】差分（diff）を表示する余裕がないときは「diff hidden」のプレースホルダーを出して、
    // 差分が省略されたことをユーザーに伝えること。
    it('keeps the diff placeholder visible without warnings on one-line bodies', () => {
      const availableTerminalHeight = 8;
      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={{
            ...editConfirmationDetails,
            fileDiff: '@@ -1 +1 @@\n-a\n+b',
            hideAlwaysAllow: true,
            hideModify: true,
          }}
          config={mockConfig}
          availableTerminalHeight={availableTerminalHeight}
          contentWidth={50}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame.split(EOL).length).toBeLessThanOrEqual(
        availableTerminalHeight,
      );
      expect(frame).toContain('diff hidden');
      expect(frame).toContain('Apply this change?');
      expect(frame).toContain('Yes, allow once');
    });

    // 【補足】非常に長い警告（長い python -c コマンド）でも、切り詰め（lines hidden）を使って
    // 全体を高さ 9 行以内に収め、質問文と選択肢が残ること。
    it('keeps compact edit warnings and diff within the available height', () => {
      const availableTerminalHeight = 9;
      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={{
            ...editConfirmationDetails,
            fileDiff:
              '@@ -1,3 +1,3 @@\n-old one\n-old two\n+new one\n+new two\n context',
            hideAlwaysAllow: true,
            hideModify: true,
            warnings: [
              'Plan mode could not determine whether this shell command is read-only. Approval applies only to this exact invocation once.',
              `Exact shell command: \`python -c "${"open('result.txt', 'a').write('changed');".repeat(12)}"\``,
            ],
          }}
          config={mockConfig}
          availableTerminalHeight={availableTerminalHeight}
          contentWidth={50}
          compactMode={true}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame.split(EOL).length).toBeLessThanOrEqual(
        availableTerminalHeight,
      );
      expect(frame).toContain('Plan mode could not determine');
      expect(frame).toContain('Exact shell command');
      expect(frame).toContain('lines hidden');
      expect(frame).toContain('Apply this change?');
      expect(frame).toContain('Yes, allow once');
      expect(frame).toContain('No');
    });

    // 【補足】IDE 連携（VS Code 拡張などで差分を表示する機能）の検証。IdeClient.getInstance を vi.spyOn で
    // 差し替え、IDE 側の差分を確定する resolveDiffFromCli の呼び出しを観察する。
    //   1. 通常の edit: Enter で承認すると IDE 側の差分を 'accepted' として確定する。
    //   2. skipIdeDiff: true の edit: IDE に差分が開かれていないので resolveDiffFromCli は呼ばず、
    //      onConfirm(ProceedOnce) だけが呼ばれる。
    // 最後に mockRestore() で spy を元に戻し、他テストへの影響を防ぐ。
    it('resolves ordinary IDE edits but skips confirmations that have no IDE diff', async () => {
      const resolveDiffFromCli = vi.fn().mockResolvedValue(undefined);
      const isDiffingEnabled = vi.fn().mockReturnValue(true);
      const getInstanceSpy = vi
        .spyOn(IdeClient, 'getInstance')
        .mockResolvedValue({
          isDiffingEnabled,
          resolveDiffFromCli,
        } as unknown as IdeClient);
      const ideConfig = {
        isTrustedFolder: () => true,
        getIdeMode: () => true,
      } as unknown as Config;

      const ordinaryOnConfirm = vi.fn().mockResolvedValue(undefined);
      const ordinary = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={{
            ...editConfirmationDetails,
            onConfirm: ordinaryOnConfirm,
          }}
          config={ideConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
      );
      await vi.waitFor(() => expect(isDiffingEnabled).toHaveBeenCalled());
      ordinary.stdin.write('\r');
      await vi.waitFor(() =>
        expect(resolveDiffFromCli).toHaveBeenCalledWith(
          '/test.txt',
          'accepted',
        ),
      );
      ordinary.unmount();

      resolveDiffFromCli.mockClear();
      isDiffingEnabled.mockClear();
      const skippedOnConfirm = vi.fn().mockResolvedValue(undefined);
      const skipped = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={{
            ...editConfirmationDetails,
            onConfirm: skippedOnConfirm,
            skipIdeDiff: true,
          }}
          config={ideConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
      );
      await vi.waitFor(() => expect(isDiffingEnabled).toHaveBeenCalled());
      skipped.stdin.write('\r');
      await vi.waitFor(() =>
        expect(skippedOnConfirm).toHaveBeenCalledWith(
          ToolConfirmationOutcome.ProceedOnce,
        ),
      );
      expect(resolveDiffFromCli).not.toHaveBeenCalled();

      skipped.unmount();
      getInstanceSpy.mockRestore();
    });
  });

  // 【補足】compactMode（コンパクト表示: 確認内容を短くまとめ、選択肢を絞った表示）のテスト群。
  describe('compactMode', () => {
    // 【補足】コンパクト表示・高さ 10 でも、分類器フォールバックの案内と全選択肢が見えること。
    it('keeps classifier fallback guidance and all choices visible', () => {
      const confirmationDetails: ToolCallConfirmationDetails = {
        type: 'exec',
        title: 'Confirm Execution',
        command: 'touch /tmp/marker',
        rootCommand: 'touch',
        hideAlwaysAllow: true,
        autoModeFallback: {
          reason: 'classifier_unavailable',
          message:
            "Auto Mode couldn't classify this action. Switching to Default Mode is recommended.",
        },
        onConfirm: vi.fn(),
      };

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={confirmationDetails}
          config={mockConfig}
          availableTerminalHeight={10}
          contentWidth={80}
          compactMode={true}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame).toContain("Auto Mode couldn't classify this action");
      expect(frame).toContain('Yes, allow once');
      expect(frame).toContain(
        'Switch to Default Mode and allow once (recommended)',
      );
      expect(frame).toContain('No');
      expect(frame).not.toContain('Allow always');
    });

    // 【補足】再試行ブロック時（選択肢 2 つ）のレイアウトで、4 行コマンドの末尾 2 行を省略して高さに収めること。
    it('budgets the two-option blocked retry layout on a tight terminal', () => {
      const confirmationDetails: ToolCallConfirmationDetails = {
        type: 'exec',
        title: 'Confirm Execution',
        command: ['line-1', 'line-2', 'line-3', 'line-4'].join('\n'),
        rootCommand: 'line-1',
        hideAlwaysAllow: true,
        autoModeFallback: {
          reason: 'classifier_blocked_retry',
          message: 'This exact action was previously blocked.',
        },
        onConfirm: vi.fn(),
      };

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={confirmationDetails}
          config={mockConfig}
          availableTerminalHeight={10}
          contentWidth={80}
          compactMode={true}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame).toContain('previously blocked');
      expect(frame).toContain('line-1');
      expect(frame).toContain('last 2 lines hidden');
      expect(frame).toContain('Yes, allow once');
      expect(frame).toContain('No');
      expect(frame).not.toContain('Switch to Default Mode');
      expect(frame).not.toContain('Allow always');
    });

    // 【補足】コンパクト表示の exec 確認: コマンド本文と汎用の質問文・3 つの選択肢を出し、
    // プロジェクト単位／ユーザー単位の「常に許可」バリエーションは省くこと。
    it('renders the command and exec-specific question for exec confirmations', () => {
      const confirmationDetails: ToolCallConfirmationDetails = {
        type: 'exec',
        title: 'Confirm Execution',
        command: 'rm -f /tmp/foo.txt',
        rootCommand: 'rm',
        onConfirm: vi.fn(),
      };

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={confirmationDetails}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
          compactMode={true}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame).toContain('rm -f /tmp/foo.txt');
      expect(frame).toContain('Do you want to proceed?');
      expect(frame).toContain('Yes, allow once');
      expect(frame).toContain('Allow always');
      expect(frame).toContain('No');
      // Compact mode swaps the type-specific exec question for the
      // generic prompt (the body already shows the command) and trims
      // project/user-scope variants.
      // 日本語: コンパクト表示では exec 固有の質問を汎用の質問に差し替え（本文にすでにコマンドが
      // 表示されているため）、プロジェクト単位／ユーザー単位の選択肢を省く。
      expect(frame).not.toContain('Allow execution of:');
      expect(frame).not.toContain('Always allow in this project');
      expect(frame).not.toContain('Always allow for this user');
    });

    // 【補足】コンパクト表示でも hideAlwaysAllow: true なら「Allow always」を出さないこと。
    it('honors hideAlwaysAllow', () => {
      const confirmationDetails: ToolCallConfirmationDetails = {
        type: 'exec',
        title: 'Confirm Execution',
        command: 'rm -f /tmp/foo.txt',
        rootCommand: 'rm',
        hideAlwaysAllow: true,
        onConfirm: vi.fn(),
      };

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={confirmationDetails}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
          compactMode={true}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame).toContain('Yes, allow once');
      expect(frame).not.toContain('Allow always');
      expect(frame).toContain('No');
    });

    // 【補足】コンパクト表示の mcp 確認: MCP サーバー名とツール名を表示し、質問・選択肢は汎用形にすること。
    it('renders MCP server and tool name for mcp confirmations', () => {
      const confirmationDetails: ToolCallConfirmationDetails = {
        type: 'mcp',
        title: 'Confirm MCP Tool',
        serverName: 'my-server',
        toolName: 'my-tool',
        toolDisplayName: 'My Tool',
        onConfirm: vi.fn(),
      };

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={confirmationDetails}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
          compactMode={true}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame).toContain('MCP Server: my-server');
      expect(frame).toContain('Tool: my-tool');
      expect(frame).toContain('Do you want to proceed?');
      expect(frame).toContain('Yes, allow once');
      expect(frame).toContain('Allow always');
      expect(frame).toContain('No');
      // Compact mode swaps the type-specific mcp question for the
      // generic prompt (the body already shows server + tool) and trims
      // project/user-scope variants.
      // 日本語: コンパクト表示では mcp 固有の質問を汎用の質問に差し替え（本文にすでにサーバー名と
      // ツール名が表示されているため）、プロジェクト単位／ユーザー単位の選択肢を省く。
      expect(frame).not.toContain('Allow execution of MCP tool');
      expect(frame).not.toContain('Always allow in this project');
      expect(frame).not.toContain('Always allow for this user');
    });

    // 【補足】コンパクト表示では複数行コマンド（ここではヒアドキュメント heredoc）の本文を 5 行で打ち切り、
    // 省略表示（... last N lines hidden ...）を出すこと。高さに余裕（50 行）があっても上限は 5 行。
    it('caps multi-line exec body at 5 lines with overflow indicator', () => {
      const lines = Array.from({ length: 12 }, (_, i) => `Line ${i + 1}`);
      const command = `cat <<'EOF'\n${lines.join('\n')}\nEOF`;
      const confirmationDetails: ToolCallConfirmationDetails = {
        type: 'exec',
        title: 'Confirm Execution',
        command,
        rootCommand: 'cat',
        onConfirm: vi.fn(),
      };

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={confirmationDetails}
          config={mockConfig}
          availableTerminalHeight={50}
          contentWidth={80}
          compactMode={true}
        />,
      );

      const frame = lastFrame() ?? '';
      // Head of the command is preserved (so the user sees what's being
      // run); the heredoc tail elides behind the overflow indicator.
      // 日本語: コマンドの先頭は残し（何が実行されるか分かるように）、ヒアドキュメントの末尾は
      // 省略表示の裏に隠れる。
      expect(frame).toContain("cat <<'EOF'");
      expect(frame).toContain('Line 1');
      expect(frame).not.toContain('Line 8');
      expect(frame).not.toContain('Line 12');
      expect(frame).toMatch(/\.{3} last \d+ lines hidden \.{3}/);
    });
  });

  // 【補足】右クリック（マウスイベント）とキー入力が 1 回の stdin チャンクにまとめて届いた場合の挙動を検証する。
  // '\x1b[<2;10;5M' は SGR 形式のマウス右ボタン押下、'\x1b[Z' は Shift+Tab、'\x1b[C' は →、'\r' は Enter。
  //   - メニュー項目あり (true): メニューが開いた後のキーはメニュー宛てであり、下層（onUnderlyingKey）にも
  //     ダイアログ（onConfirm）にも届かないこと。次の Enter はメニュー項目を選び、その次の Enter で
  //     ようやくダイアログが承認される。
  //   - メニュー項目なし (false): メニューは開かないので、キーは下層にそのまま届くこと。
  // OpenOnRightPress はマウスイベントを購読して右クリックでメニューを開くテスト用コンポーネント。
  // act() は React の状態更新・副作用を確定させてから次に進むためのラッパー。
  it.each([true, false])(
    'handles a right-click and keys in one stdin chunk (menu items: %s)',
    async (hasItems) => {
      const onConfirm = vi.fn().mockResolvedValue(undefined);
      const onMenuSelect = vi.fn();
      const onUnderlyingKey = vi.fn();
      const onMenuChange = vi.fn();
      const OpenOnRightPress = () => {
        const { subscribeMouse, unsubscribeMouse } = useKeypressContext();
        const { menu, openMenu } = useContextMenu();
        useKeypress(onUnderlyingKey, { isActive: menu === null });
        useEffect(() => {
          const handler = () => {
            openMenu(
              hasItems
                ? [
                    {
                      id: 'open-link',
                      label: 'Open Link',
                      onSelect: onMenuSelect,
                    },
                  ]
                : [],
              { x: 0, y: 0 },
            );
            // AppContainer is outside the provider and relies on this callback. （AppContainer は Provider の外側にあり、メニューの開閉をこのコールバックで知る）
            expect(onMenuChange).toHaveBeenLastCalledWith(hasItems);
          };
          subscribeMouse(handler);
          return () => unsubscribeMouse(handler);
        }, [subscribeMouse, unsubscribeMouse, openMenu]);
        return null;
      };
      const { stdin } = render(
        withProviders(
          <ContextMenuProvider onMenuChange={onMenuChange}>
            <ToolConfirmationMessage
              confirmationDetails={{
                type: 'exec',
                title: 'Confirm Execution',
                command: 'echo test',
                rootCommand: 'echo',
                onConfirm,
              }}
              config={mockConfig}
              availableTerminalHeight={30}
              contentWidth={80}
            />
            <OpenOnRightPress />
            <ContextMenuOverlay />
          </ContextMenuProvider>,
        ),
      );
      await act(async () => {});
      await act(async () => {
        stdin.write('\x1b[<2;10;5M\x1b[Z\x1b[C\r');
      });
      if (hasItems) {
        expect(onUnderlyingKey).not.toHaveBeenCalled();
        expect(onConfirm).not.toHaveBeenCalled();
        expect(onMenuSelect).not.toHaveBeenCalled();
        // Once rendered, Enter belongs to the menu, then to the dialog again. （描画後の Enter はまずメニューが受け取り、その後は再びダイアログが受け取る）
        await act(async () => {
          stdin.write('\r');
        });
        expect(onMenuSelect).toHaveBeenCalledTimes(1);
        expect(onConfirm).not.toHaveBeenCalled();
        await act(async () => {
          stdin.write('\r');
        });
      } else {
        expect(onUnderlyingKey).toHaveBeenCalled();
      }
      await vi.waitFor(() =>
        expect(onConfirm).toHaveBeenCalledWith(
          ToolConfirmationOutcome.ProceedOnce,
        ),
      );
    },
  );

  it('does not act on a key aimed at an open context menu', async () => {
    // The teammate tab mounts this dialog while AgentChatContent's
    // ContentMouseController makes the right-click menu openable there.
    // KeypressContext broadcasts to every subscriber and discards return
    // values (the overlay cannot consume a key for us), so the dialog has to
    // go quiet itself — RadioButtonSelect's initialIndex is 0 with
    // "allow once" first, so one Enter aimed at "Open Link" would otherwise
    // approve the pending call and Esc would silently deny it.
    //
    // 日本語
    // チームメイト（teammate）タブではこのダイアログが表示されている間も、AgentChatContent の
    // ContentMouseController によって右クリックメニューを開けてしまう。KeypressContext はキー入力を全購読者に
    // 配信し、戻り値を無視する（オーバーレイがキーを「消費」して止めることはできない）ため、
    // メニューが開いている間はダイアログ自身が入力を無視しなければならない。RadioButtonSelect の
    // initialIndex は 0 で先頭が「1 回許可」なので、「Open Link」を選ぶつもりの Enter が保留中の呼び出しを
    // 承認してしまい、Esc は黙って拒否してしまう。
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Execution',
      command: 'touch /tmp/marker',
      rootCommand: 'touch',
      onConfirm,
    };

    const { stdin } = render(
      withProviders(
        <ContextMenuProvider>
          <ToolConfirmationMessage
            confirmationDetails={confirmationDetails}
            config={mockConfig}
            availableTerminalHeight={30}
            contentWidth={80}
          />
          <MenuProbe />
        </ContextMenuProvider>,
      ),
    );

    // Control: with no menu open, Enter still approves the pending call. （対照実験: メニューが閉じていれば Enter で通常どおり承認される）
    stdin.write('\r');
    await vi.waitFor(() =>
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
      ),
    );
    onConfirm.mockClear();

    await act(async () => {
      menuApi?.openMenu(
        [{ id: 'open-link', label: 'Open Link', onSelect: () => {} }],
        { x: 4, y: 2 },
      );
    });
    expect(menuApi?.menu).not.toBeNull();

    await act(async () => {
      stdin.write('\r'); // would approve (ProceedOnce is index 0) （本来なら承認になる: ProceedOnce が 0 番目）
      stdin.write('\x1b'); // would deny (handleConfirm(Cancel)) （本来なら拒否になる）
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('does not submit a nested custom answer aimed at an open context menu', async () => {
    // The `ask_user_question` flavour nests a free-text TextInput one level
    // below the dialog's own subscriber. Quieting only the dialog left that
    // input hot, so one Enter aimed at "Open Link" submitted the half-typed
    // draft as the answer and the teammate round proceeded on it.
    //
    // 日本語
    // `ask_user_question`（ユーザーへの質問）型では、ダイアログ自身の購読者の 1 段下に自由入力の
    // TextInput が入れ子になっている。ダイアログだけを静かにしてもその入力欄は有効なままで、
    // 「Open Link」を選ぶつもりの Enter が入力途中の下書きを回答として送信し、チームメイトの処理が
    // その回答で進んでしまっていた。
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'ask_user_question',
      title: 'Question',
      questions: [
        {
          question: 'What is your favorite color?',
          header: 'Color',
          options: [
            { label: 'Red', description: 'A warm color' },
            { label: 'Blue', description: 'A cool color' },
            { label: 'Green', description: '' },
          ],
          multiSelect: false,
        },
      ],
      onConfirm,
    };

    const { stdin } = render(
      withProviders(
        <ContextMenuProvider>
          <ToolConfirmationMessage
            confirmationDetails={confirmationDetails}
            config={mockConfig}
            availableTerminalHeight={30}
            contentWidth={80}
          />
          <MenuProbe />
        </ContextMenuProvider>,
      ),
    );

    // 【補足】settle は 60ms 待って React の再描画・副作用を落ち着かせるヘルパー。
    const settle = () =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
      });

    // Row 4 is the custom answer; typing into it mounts the nested input. （4 行目は自由回答。そこに入力すると入れ子の入力欄がマウントされる）
    await settle();
    await act(async () => {
      stdin.write('4');
    });
    await settle();
    await act(async () => {
      stdin.write('draft');
    });
    await settle();

    // Control: with no menu open, Enter submits exactly that draft — which is
    // also the proof the nested input is mounted and live.
    // 日本語: 対照実験。メニューが閉じていれば Enter でその下書きがそのまま送信される —
    // これは入れ子の入力欄が実際にマウントされ、動作していることの証明にもなる。
    await act(async () => {
      stdin.write('\r');
    });
    await vi.waitFor(() =>
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { 0: 'draft' } },
      ),
    );
    onConfirm.mockClear();

    await act(async () => {
      menuApi?.openMenu(
        [{ id: 'open-link', label: 'Open Link', onSelect: () => {} }],
        { x: 4, y: 2 },
      );
    });
    expect(menuApi?.menu).not.toBeNull();

    await act(async () => {
      stdin.write('\r'); // aimed at "Open Link", not at the draft （下書きではなく「Open Link」を狙った Enter）
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    expect(onConfirm).not.toHaveBeenCalled();
  });
});
