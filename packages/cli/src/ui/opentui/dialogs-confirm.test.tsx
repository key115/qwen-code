/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * Tests for the tool-confirmation dialog: outcome-option construction and
 * the settle paths of {@link OpenTuiToolConfirmation} — Esc cancels, Enter
 * commits the highlighted outcome, ask_user_question answers flow through the
 * payload, a question with no options settles as cancel, and a settled call
 * can never settle twice.
 *
 * 日本語
 * ツール実行確認ダイアログのテスト。選択肢（outcome option）の組み立てと、
 * {@link OpenTuiToolConfirmation} の確定（settle）経路を検証する: Esc でキャンセル、
 * Enter でハイライト中の選択肢を確定、ask_user_question の回答がペイロード経由で渡る、
 * 選択肢のない質問はキャンセルとして確定する、そして一度確定した呼び出しは二度と確定しない。
 */

// 【補足】このファイルの役割: dialogs-confirm.tsx のテスト。AI エージェントがシェル実行・ファイル編集・MCP ツール等を
// 呼ぶ前に「実行してよいか」をユーザーに尋ねるダイアログ（OpenTuiToolConfirmation）と、
// プロジェクト定義のフック承認ダイアログ（OpenTuiProjectHooksApprovalDialog）を対象とする。
// ユーザーの選択は confirmationDetails.onConfirm(outcome, payload) でコア側（ツールスケジューラ）へ返され、
// ツールを実行するか・許可ルールを保存するか・キャンセルするかが決まる。
// 後半の ask_user_question は「エージェントがユーザーに選択式の質問をするツール」で、複数質問のタブ切り替え、
// 自由記述欄、複数選択、1 回の stdin 読み込みで届く連続キー（バースト）の扱いを細かく検証している。
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, render } from '@testing-library/react';

// theme.ts builds a SyntaxStyle at module scope, which needs the OpenTUI
// native FFI — unavailable in the test runtime. Stub the graphics surface.
// theme.ts はモジュール読み込み時に SyntaxStyle を作り、それには OpenTUI の
// ネイティブ FFI が必要だがテスト実行環境にはない。そこで描画まわりのモジュールをスタブに置き換える。
// 【補足】decodePasteBytes は貼り付けイベントのバイト列を UTF-8 文字列に戻す関数の簡易版。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
  decodePasteBytes: (bytes: Uint8Array) => Buffer.from(bytes).toString('utf8'),
}));

// 【補足】vi.hoisted() で、巻き上げられる vi.mock() からも参照できる共有状態を作る。
// keyboardHandlers / pasteHandlers: マウント中のキー入力・貼り付け受信者。dimensions: 偽の端末サイズ。
const mocks = vi.hoisted(() => {
  const state = {
    keyboardHandlers: [] as Array<(key: unknown) => void>,
    pasteHandlers: [] as Array<(event: unknown) => void>,
    dimensions: { width: 110, height: 40 },
  };
  // The components carry the @opentui/react JSX import source; map its
  // primitive elements to DOM nodes so @testing-library/react can mount them.
  // 日本語
  // コンポーネントは @opentui/react の JSX import source を使っているので、その基本要素を DOM ノードに
  // 対応付け、@testing-library/react でマウントできるようにする。
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text') {
        // `bg` is the one style prop carried through: the dialog gives a
        // background colour to exactly one cell, the software cursor.
        // 日本語
        // `bg` は唯一引き継ぐスタイル属性: ダイアログが背景色を付けるのはちょうど 1 セル、
        // つまりソフトウェアカーソル（自前で描くカーソル）だけ。data-bg 属性として残し、cursorCell() で位置を調べる。
        // 【補足】data-id も残し、スクリーンリーダー向けの選択状態（selected/unselected）をテストで参照できるようにする。
        const bg = (config as { bg?: string }).bg;
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          {
            ...(key === undefined ? null : { key }),
            ...(bg === undefined ? null : { 'data-bg': bg }),
            'data-id': (config as { id?: string } | null)?.id,
          },
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return { state, buildJsxRuntime };
});

vi.mock('@opentui/react', async () => {
  const React = await import('react');
  // Mount-stable registration: the wrapper is registered once per consumer and
  // always invokes the latest handler closure — the real renderer's semantics —
  // so a re-render cannot multiply the deliveries of a single key event.
  // 日本語
  // マウント中は登録が変わらない方式: 受信者ごとにラッパーを 1 回だけ登録し、常に最新のハンドラ（クロージャ）を呼ぶ。
  // これは実レンダラーと同じ意味論で、再描画によって 1 つのキーイベントの配信回数が増えることがない。
  const useStableHandler = (
    handlers: Array<(event: unknown) => void>,
    handler: (event: unknown) => void,
  ) => {
    const ref = React.useRef(handler);
    ref.current = handler;
    React.useEffect(() => {
      const fn = (event: unknown) => ref.current(event);
      handlers.push(fn);
      return () => {
        const index = handlers.indexOf(fn);
        if (index >= 0) handlers.splice(index, 1);
      };
    }, [handlers]);
  };
  return {
    useAppContext: (
      await import('../../test-utils/opentui-catalog.js')
    ).catalogAppContext(mocks.state.keyboardHandlers),
    useKeyboard: (handler: (key: unknown) => void) =>
      useStableHandler(mocks.state.keyboardHandlers, handler),
    usePaste: (handler: (event: unknown) => void) =>
      useStableHandler(mocks.state.pasteHandlers, handler),
    useTerminalDimensions: () => mocks.state.dimensions,
  };
});
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());

import {
  ToolConfirmationOutcome,
  type Config,
  type ToolCallConfirmationDetails,
  type ToolConfirmationPayload,
  type ToolExecuteConfirmationDetails,
  type ToolPlanConfirmationDetails,
} from '@qwen-code/qwen-code-core';
import {
  buildConfirmationPrompt,
  OpenTuiProjectHooksApprovalDialog,
  OpenTuiToolConfirmation,
} from './dialogs-confirm.js';
import {
  layoutProjectHooksLines,
  PROJECT_HOOKS_DIALOG_DESCRIPTION,
  PROJECT_HOOKS_DIALOG_TITLE,
  ProjectHooksApprovalChoice,
} from '../components/hooks/ProjectHooksApprovalDialog.js';

// 【補足】確認ダイアログが呼ぶ onConfirm の何もしない版（結果を検証しないテスト用）。
const onConfirmNoop = async () => {};

/** The dialog only ever asks the config whether the folder is trusted. （ダイアログが config に問い合わせるのは、フォルダが信頼済みかどうかだけ。） */
const fakeConfig = (isTrustedFolder: boolean): Config =>
  ({ isTrustedFolder: () => isTrustedFolder }) as unknown as Config;

const trustedConfig = fakeConfig(true);

// 【補足】シェルコマンド実行（exec）の確認詳細を作る。hideAlwaysAllow が true なら「常に許可」系の選択肢を隠す。
const execDetails = (
  hideAlwaysAllow?: boolean,
): ToolExecuteConfirmationDetails => ({
  type: 'exec',
  title: 'Run command',
  onConfirm: onConfirmNoop,
  hideAlwaysAllow,
  command: 'ls -la',
  rootCommand: 'ls',
});

// 【補足】ask_user_question（エージェントからの選択式の質問）の確認詳細を作る。options 未指定なら選択肢 A の 1 つだけ。
const askDetails = (
  options?: Array<{ label: string; description: string }>,
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void> = async () => {},
  multiSelect?: boolean,
): ToolCallConfirmationDetails => ({
  type: 'ask_user_question',
  title: 'A question',
  questions: [
    {
      question: 'Pick one',
      header: 'Choice',
      multiSelect,
      options: options ?? [{ label: 'A', description: 'option a' }],
    },
  ],
  onConfirm,
});

// 【補足】プラン承認（plan モードで作った計画を実行してよいか）の確認詳細を作る。
// prePlanMode はプランモードに入る前の承認モード（例: auto_edit）。承認時にそこへ戻す選択肢のラベルに使われる。
const planDetails = (prePlanMode?: string): ToolPlanConfirmationDetails => ({
  type: 'plan',
  title: 'Approve this plan?',
  plan: 'step one',
  prePlanMode,
  onConfirm: onConfirmNoop,
});

// 【補足】buildConfirmationPrompt(details, isTrustedFolder): 確認の種類（exec/edit/plan/mcp 等）に応じて
// 質問文と選択肢（ラベルと ToolConfirmationOutcome の値）を組み立てる純粋関数のテスト。
// ProceedOnce = 今回だけ許可、ProceedAlwaysProject/User = プロジェクト/ユーザー単位で恒久的に許可ルールを保存、
// ProceedAlways = セッション中は常に許可、Cancel = 拒否。
describe('buildConfirmationPrompt', () => {
  // 【補足】permissionRules（例: 'Bash(touch *)'）があると、「常に許可」行に実際に付与される範囲が表示される。
  it('names the granted scope in the exec always-allow rows', () => {
    const prompt = buildConfirmationPrompt(
      { ...execDetails(), permissionRules: ['Bash(touch *)'] },
      true,
    );
    expect(prompt.question).toBe("Allow execution of: 'ls'?");
    expect(prompt.options.map((o) => o.label)).toEqual([
      'Yes, allow once',
      "Always allow run 'touch *' commands in this project",
      "Always allow run 'touch *' commands for this user",
      'No, suggest changes (esc)',
    ]);
    expect(prompt.options.map((o) => o.value)).toEqual([
      ToolConfirmationOutcome.ProceedOnce,
      ToolConfirmationOutcome.ProceedAlwaysProject,
      ToolConfirmationOutcome.ProceedAlwaysUser,
      ToolConfirmationOutcome.Cancel,
    ]);
  });

  it('falls back to the unscoped labels when no rules are supplied', () => {
    const labels = buildConfirmationPrompt(execDetails(), true).options.map(
      (o) => o.label,
    );
    expect(labels).toContain('Always allow in this project');
    expect(labels).toContain('Always allow for this user');
  });

  it('drops the always-allow rows in an untrusted folder', () => {
    // Granting a durable rule for a workspace the user has not trusted is not
    // a decision the dialog may offer — ink gates these the same way.
    // 日本語
    // ユーザーが信頼していないワークスペースに恒久的な許可ルールを与えることは、ダイアログが提示してよい判断ではない。
    // ink 版も同じ条件でこれらの行を出さない。
    // 【補足】悪意あるリポジトリを開いた直後に「常に許可」を誤って選び、危険なコマンドが自動実行されるのを防ぐ安全策。
    const values = buildConfirmationPrompt(
      { ...execDetails(), permissionRules: ['Bash(touch *)'] },
      false,
    ).options.map((o) => o.value);
    expect(values).toEqual([
      ToolConfirmationOutcome.ProceedOnce,
      ToolConfirmationOutcome.Cancel,
    ]);
  });

  it('drops the always-allow rows when hideAlwaysAllow is set', () => {
    const values = buildConfirmationPrompt(execDetails(true), true).options.map(
      (o) => o.value,
    );
    expect(values).toEqual([
      ToolConfirmationOutcome.ProceedOnce,
      ToolConfirmationOutcome.Cancel,
    ]);
  });

  // 【補足】ファイル編集（edit）では、恒久ルールの保存ではなくセッション中のみの「常に許可」（ProceedAlways）を提示する。
  it('offers edit a session-wide allow-always, not a persisted rule', () => {
    const prompt = buildConfirmationPrompt(
      {
        type: 'edit',
        title: 'Confirm Edit',
        fileName: 'a.txt',
        filePath: '/w/a.txt',
        fileDiff: '',
        originalContent: null,
        newContent: 'x',
        onConfirm: onConfirmNoop,
      },
      true,
    );
    expect(prompt.question).toBe('Apply this change?');
    expect(prompt.options.map((o) => o.value)).toEqual([
      ToolConfirmationOutcome.ProceedOnce,
      ToolConfirmationOutcome.ProceedAlways,
      ToolConfirmationOutcome.Cancel,
    ]);
  });

  // 【補足】プラン承認の選択肢: 元のモードに戻して実行 / 常に許可で実行 / 今回だけ / 計画を続ける（Esc）。
  it('offers the plan outcomes, including restoring the previous mode', () => {
    const prompt = buildConfirmationPrompt(planDetails('auto_edit'), true);
    expect(prompt.question).toBe('Approve this plan?');
    expect(prompt.options.map((o) => o.value)).toEqual([
      ToolConfirmationOutcome.RestorePrevious,
      ToolConfirmationOutcome.ProceedAlways,
      ToolConfirmationOutcome.ProceedOnce,
      ToolConfirmationOutcome.Cancel,
    ]);
    expect(prompt.options[0].label).toBe(
      'Yes, restore previous mode (auto_edit)',
    );
    expect(prompt.options[3].label).toBe('No, keep planning (esc)');
  });

  it('defaults the plan restore label when no previous mode is recorded', () => {
    expect(buildConfirmationPrompt(planDetails(), true).options[0].label).toBe(
      'Yes, restore previous mode (default)',
    );
  });

  // 【補足】hideAlwaysAllow は明示的に true のときだけ効き、false なら通常どおり「常に許可」行が出る。
  it('suppresses only on an explicit hideAlwaysAllow true', () => {
    const values = buildConfirmationPrompt(
      { ...execDetails(), hideAlwaysAllow: false },
      true,
    ).options.map((o) => o.value);
    expect(values).toContain(ToolConfirmationOutcome.ProceedAlwaysProject);
  });

  // 【補足】AUTO モード（分類器が安全と判断した操作を自動承認するモード）で分類器が使えず確認に回ってきた場合、
  // 「今回は許可して通常モードへ切り替える」選択肢が追加される。
  it('offers to leave AUTO mode when the classifier was unavailable', () => {
    const values = buildConfirmationPrompt(
      {
        ...execDetails(),
        autoModeFallback: {
          reason: 'classifier_unavailable',
          message: 'classifier down',
        },
      },
      false,
    ).options.map((o) => o.value);
    expect(values).toEqual([
      ToolConfirmationOutcome.ProceedOnce,
      ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
      ToolConfirmationOutcome.Cancel,
    ]);
  });

  // 【補足】分類器停止以外の理由（ここでは拒否回数過多 total_denial）では、モード切り替えの選択肢は出さない。
  it('does not offer the AUTO-mode switch for an unrelated fallback reason', () => {
    const values = buildConfirmationPrompt(
      {
        ...execDetails(),
        autoModeFallback: { reason: 'total_denial', message: 'too many' },
      },
      false,
    ).options.map((o) => o.value);
    expect(values).not.toContain(
      ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
    );
  });
});

// 【補足】OpenTuiToolConfirmation コンポーネントの操作テスト。キー入力から onConfirm がどう呼ばれるかを確認する。
describe('OpenTuiToolConfirmation', () => {
  // 【補足】キーを 1 つ全受信者へ配る。act() で React の状態更新を確定させる。
  function press(key: { name: string; sequence?: string; ctrl?: boolean }) {
    act(() => {
      for (const handler of mocks.state.keyboardHandlers) handler(key);
    });
  }

  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.pasteHandlers = [];
    mocks.state.dimensions = { width: 110, height: 40 };
  });

  // 【補足】Esc でキャンセルが 1 回だけ確定し、その後の Enter や Esc では再度確定しないこと
  // （二重確定するとツールスケジューラ側の状態が壊れるため）。
  it('settles Cancel on Esc exactly once, whatever arrives afterwards', () => {
    const onConfirm = vi.fn(async () => {});
    const onSettled = vi.fn();
    render(
      <OpenTuiToolConfirmation
        call={{
          callId: 'call-1',
          name: 'run_shell_command',
          confirmationDetails: { ...execDetails(), onConfirm },
        }}
        config={trustedConfig}
        onSettled={onSettled}
      />,
    );
    press({ name: 'escape' });
    press({ name: 'return', sequence: '\r' });
    press({ name: 'escape' });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith(
      ToolConfirmationOutcome.Cancel,
      undefined,
    );
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  // 【補足】初期ハイライトは先頭行（Yes, allow once）なので、Enter で ProceedOnce が確定する。
  it('commits the highlighted outcome on Enter', () => {
    const onConfirm = vi.fn(async () => {});
    render(
      <OpenTuiToolConfirmation
        call={{
          callId: 'call-1',
          name: 'run_shell_command',
          confirmationDetails: { ...execDetails(), onConfirm },
        }}
        config={trustedConfig}
        onSettled={() => {}}
      />,
    );
    press({ name: 'return', sequence: '\r' });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      undefined,
    );
  });

  // 【補足】ask_user_question では、回答は ProceedOnce と、質問番号 → 選んだラベルの answers ペイロードで返る。
  it('answers an ask_user_question as ProceedOnce with the answers payload', () => {
    const onConfirm = vi.fn<
      (
        outcome: ToolConfirmationOutcome,
        payload?: ToolConfirmationPayload,
      ) => Promise<void>
    >(async () => {});
    render(
      <OpenTuiToolConfirmation
        call={{
          callId: 'call-1',
          name: 'ask_user_question',
          confirmationDetails: askDetails(undefined, onConfirm),
        }}
        config={trustedConfig}
        onSettled={() => {}}
      />,
    );
    press({ name: 'return', sequence: '\r' });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    const [outcome, payload] = onConfirm.mock.calls[0];
    expect(outcome).toBe(ToolConfirmationOutcome.ProceedOnce);
    expect(payload).toEqual({ answers: { '0': 'A' } });
  });

  // 【補足】選択肢が 0 件の質問は答えようがないので、マウント直後にキャンセルとして確定する（ダイアログが固まらないように）。
  it('settles Cancel when a question offers no options (nothing to answer)', () => {
    const onConfirm = vi.fn(async () => {});
    render(
      <OpenTuiToolConfirmation
        call={{
          callId: 'call-1',
          name: 'ask_user_question',
          confirmationDetails: askDetails([], onConfirm),
        }}
        config={trustedConfig}
        onSettled={() => {}}
      />,
    );
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith(
      ToolConfirmationOutcome.Cancel,
      undefined,
    );
  });

  // 【補足】ask_user_question の詳細な操作フロー。質問ごとにタブ（チップ）があり、最後に Submit タブで回答を確認して送信する。
  // 各質問の選択肢の下には「Type something...」という自由記述行がある。
  describe('ask_user_question flow', () => {
    const twoOptions = [
      { label: 'A', description: 'the first option' },
      { label: 'B', description: 'the second option' },
    ];

    // 【補足】3 問構成のテストデータ: Deploy（単一選択）、Region（単一選択）、Notify（複数選択 multiSelect）。
    const multiAskDetails = (
      onConfirm: (
        outcome: ToolConfirmationOutcome,
        payload?: ToolConfirmationPayload,
      ) => Promise<void>,
    ): ToolCallConfirmationDetails => ({
      type: 'ask_user_question',
      title: 'Three questions',
      questions: [
        {
          question: 'Pick a deploy target?',
          header: 'Deploy',
          options: [
            { label: 'staging', description: 'the staging target' },
            { label: 'prod', description: 'the production target' },
          ],
        },
        {
          question: 'Pick a region?',
          header: 'Region',
          options: [
            { label: 'eu', description: 'the eu region' },
            { label: 'us', description: 'the us region' },
          ],
        },
        {
          question: 'Pick channels?',
          header: 'Notify',
          multiSelect: true,
          options: [
            { label: 'mail', description: 'the mail channel' },
            { label: 'chat', description: 'the chat channel' },
          ],
        },
      ],
      onConfirm,
    });

    // 【補足】ダイアログをマウントして、テキスト内容を調べるためのコンテナ要素を返す。
    function mount(details: ToolCallConfirmationDetails): HTMLElement {
      return render(
        <OpenTuiToolConfirmation
          call={{
            callId: 'call-1',
            name: 'ask_user_question',
            confirmationDetails: details,
          }}
          config={trustedConfig}
          onSettled={() => {}}
        />,
      ).container;
    }

    // 【補足】質問タブの選択状態が data-id（スクリーンリーダー用の識別子）に反映され、選択中のタブには
    // 「▸ 」マーカーが付くことを確認する。ヘッダー自体が '▸' を含む場合も、装飾マーカーと区別できることを見る。
    it('provides selected state and decorative markers from actual question chips', () => {
      const details = multiAskDetails(async () => {});
      if (details.type === 'ask_user_question')
        details.questions[0].header = '▸ Deploy';
      const container = mount(details);
      const first = container.querySelector(
        '[data-id="screen-reader-selected-question-tab"]',
      );
      expect(first?.textContent).toContain('▸ ▸ Deploy');
      press({ name: 'right', sequence: '' });
      expect(first?.getAttribute('data-id')).toBe(
        'screen-reader-unselected-question-tab',
      );
      expect(first?.textContent?.trim()).toBe('▸ Deploy');
      expect(
        container.querySelector(
          '[data-id="screen-reader-selected-question-tab"]',
        )?.textContent,
      ).toContain('▸ Region');
      press({ name: 'right', sequence: '' });
      press({ name: 'right', sequence: '' });
      const submit = container.querySelector(
        '[data-id="screen-reader-selected-submit-tab"]',
      );
      expect(submit?.textContent).toBe('▸ Submit');
      press({ name: 'left', sequence: '' });
      expect(submit?.getAttribute('data-id')).toBe(
        'screen-reader-unselected-submit-tab',
      );
      expect(submit?.textContent?.trim()).toBe('Submit');
    });

    // 【補足】1 文字ずつ別々の act で押す（各キーの間に再描画が入る、通常のタイピング）。
    function typeChars(text: string) {
      for (const char of text) press({ name: char, sequence: char });
    }

    /** Every character in one batch, as a burst of keypresses arrives. （全文字を 1 回の更新バッチにまとめる。連続したキー入力がまとめて届いた場合を再現する。） */
    function typeBatched(text: string) {
      act(() => {
        for (const char of text) {
          for (const handler of mocks.state.keyboardHandlers) {
            handler({ name: char, sequence: char });
          }
        }
      });
    }

    /**
     * Several keys in one batch. A held arrow key auto-repeats at ~30 ms and the
     * terminal delivers the events in one read, so every key of the burst is
     * handled against the same render.
     *
     * 日本語
     * 複数のキーを 1 つのバッチで送る。押しっぱなしの矢印キーは約 30 ms ごとに自動リピートし、
     * 端末はそれらのイベントを 1 回の読み込みでまとめて渡すので、バースト内の全キーは同じ描画結果に対して処理される。
     * 【補足】このファイルで繰り返し出てくる「同じ read（1 回の stdin 読み込み）」「同じバッチ」とは、この状況のこと。
     * ハンドラは描画時点の古い state をクロージャで見ているため、最新の状態は ref などで追跡しないと
     * 2 つ目以降のキーが古い状態に基づいて処理されてしまう。後続のテストの多くはこの不具合の再発防止。
     */
    function pressBatched(keys: Array<{ name: string; sequence?: string }>) {
      act(() => {
        for (const key of keys) {
          for (const handler of mocks.state.keyboardHandlers) {
            handler(key);
          }
        }
      });
    }

    // 【補足】ブラケットペースト（端末の貼り付けイベント）を全貼り付け受信者に送る。
    function paste(text: string) {
      act(() => {
        for (const handler of mocks.state.pasteHandlers) {
          handler({
            bytes: new TextEncoder().encode(text),
            preventDefault: () => {},
          });
        }
      });
    }

    /** ink pauses before swapping tabs so the ✓ on the answered row shows. （ink 版は、回答済みの行に付く ✓ が見えるよう、タブを切り替える前に少し待つ。） */
    // 【補足】その待ち時間（ソースでは 150 ms）を偽タイマーで 200 ms 進めて消化する。
    function settleAdvance() {
      act(() => {
        vi.advanceTimersByTime(200);
      });
    }

    /** The character the software cursor is drawn on. （ソフトウェアカーソルが描かれている文字。） */
    function cursorCell(container: HTMLElement): string {
      const cell = container.querySelector('[data-bg]');
      if (!cell) throw new Error('no cursor cell is drawn');
      return cell.textContent ?? '';
    }

    // 【補足】回答後の待ち時間（setTimeout）を制御するため、このブロックでは偽タイマー（vi.useFakeTimers）を使う。
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    // 【補足】ヘッダーを '-' で 30 桁に埋める。チップ行（質問タブの並び）の幅計算を試すための長いヘッダーを作る。
    const wide = (tag: string) => tag.padEnd(30, '-');
    const twoWideHeaders = (
      onConfirm: (
        outcome: ToolConfirmationOutcome,
        payload?: ToolConfirmationPayload,
      ) => Promise<void>,
    ): ToolCallConfirmationDetails => ({
      type: 'ask_user_question',
      title: 'Two questions',
      questions: [
        {
          question: 'Pick a deploy target?',
          header: wide('deploy'),
          options: [{ label: 'staging', description: 'the staging target' }],
        },
        {
          question: 'Pick a region?',
          header: wide('region'),
          options: [{ label: 'eu', description: 'the eu region' }],
        },
      ],
      onConfirm,
    });

    it('fits headers that fill the chip row, and still clips ones that cannot fit', () => {
      // Eighty columns leaves this row room for both headers, and it is this arm
      // that fails when ink's transcript indent is charged to it as well.
      // 日本語
      // 80 桁ならこの行には両方のヘッダーを置く余裕がある。ink 版のトランスクリプト用のインデントまで
      // この行に計上してしまうと、まさにこのケースが失敗する。
      mocks.state.dimensions = { width: 80, height: 40 };
      const room = mount(twoWideHeaders(async () => {})).textContent ?? '';
      expect(room).toContain(wide('deploy'));
      expect(room).toContain(wide('region'));

      // Forty columns less leaves no room, so the cap still bites — and what
      // survives of the header is still on the row, which is what tells a
      // clipped chip apart from a row that drew no header at all.
      // 日本語
      // さらに 40 桁減らすと余裕がなくなるので、上限が効いて切り詰められる。それでも切り詰められたヘッダーの一部は
      // 行に残っている。これが「切り詰められたチップ」と「ヘッダーを描画しなかった行」を見分ける手がかりになる。
      mocks.state.dimensions = { width: 40, height: 40 };
      const tight = mount(twoWideHeaders(async () => {})).textContent ?? '';
      expect(tight).not.toContain(wide('deploy'));
      expect(tight).toContain('deploy');
    });

    it('re-fits the chip row once its answered headers carry the mark', () => {
      // Each answered header gains a " ✓" that the row's own budget pays for, so
      // the row that fit both headers whole while they went unanswered has to
      // clip once both are answered. Measured at the width the arm above passes
      // at, so the only thing that moved is the answer count.
      // 日本語
      // 回答済みのヘッダーには " ✓" が付き、その幅は行の予算から払われる。そのため未回答の間は両ヘッダーを
      // 省略なしで収めていた行も、両方回答すると切り詰めが必要になる。上のケースが通る幅で測るので、
      // 変わったのは回答数だけ。
      mocks.state.dimensions = { width: 80, height: 40 };
      const container = mount(twoWideHeaders(async () => {}));
      expect(container.textContent ?? '').toContain(wide('deploy'));

      press({ name: '1', sequence: '1' });
      settleAdvance();
      press({ name: '1', sequence: '1' });
      settleAdvance();

      // Answering the second question lands on the Submit tab, whose review
      // list prints each header in full, so the row under measurement is the
      // text ahead of that list rather than the whole container.
      // 日本語
      // 2 問目に答えると Submit タブに移り、その確認一覧は各ヘッダーを省略なしで表示する。
      // そのため測定対象はコンテナ全体ではなく、その一覧より前のテキスト（チップ行）とする。
      const chipRow = (container.textContent ?? '').split('Your answers:')[0];
      expect(chipRow).toContain('✓');
      expect(chipRow).toContain('deploy');
      expect(chipRow).not.toContain(wide('deploy'));
    });

    // 【補足】各選択肢に番号と説明が付き、最後に自由記述行「n. Type something...」が並ぶこと。
    it('numbers each option and renders its description and the free-text row', () => {
      const text = mount(multiAskDetails(async () => {})).textContent ?? '';
      expect(text).toContain('1. staging');
      expect(text).toContain('the staging target');
      expect(text).toContain('2. prod');
      expect(text).toContain('3. Type something...');
    });

    // 【補足】単一選択の質問では、数字キーでその番号の選択肢が即座に確定する（1 問だけなので送信まで進む）。
    it('commits a predefined option straight from its digit', () => {
      const onConfirm = vi.fn(async () => {});
      mount(askDetails(twoOptions, onConfirm));
      press({ name: '2', sequence: '2' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'B' } },
      );
    });

    // 【補足】自由記述行の番号（ここでは 3）を押した場合は確定せず、カーソルがその行に移って入力待ちになる。
    it("only moves the cursor onto the free-text row for that row's own digit", () => {
      const onConfirm = vi.fn(async () => {});
      const container = mount(askDetails(twoOptions, onConfirm));
      press({ name: '3', sequence: '3' });
      expect(onConfirm).not.toHaveBeenCalled();
      typeChars('own answer');
      expect(container.textContent ?? '').toContain('> own answer');
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'own answer' } },
      );
    });

    // 【補足】自由記述欄で Backspace が直前の 1 文字を消すこと。
    it('deletes the last typed character on backspace', () => {
      const onConfirm = vi.fn(async () => {});
      mount(askDetails(twoOptions, onConfirm));
      press({ name: '3', sequence: '3' });
      typeChars('abc');
      press({ name: 'backspace' });
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'ab' } },
      );
    });

    // 【補足】自由記述欄にフォーカスがあるとき、貼り付けた文字列が追記されること。
    it('appends a bracketed paste to the free-text row', () => {
      const onConfirm = vi.fn(async () => {});
      mount(askDetails(twoOptions, onConfirm));
      press({ name: '3', sequence: '3' });
      paste('a pasted answer');
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'a pasted answer' } },
      );
    });

    it('drops a paste that arrives while the cursor was on an option row', () => {
      // The composer is unmounted while this dialog owns the screen, so a
      // bracketed paste has nowhere else to go — but a row the cursor is not on
      // takes no key, and a paste is no different from one.
      // 日本語
      // このダイアログが画面を占有している間は入力欄（composer）がアンマウントされているので、
      // ブラケットペーストの行き先は他にない。しかしカーソルが乗っていない行はキーを受け付けず、
      // 貼り付けもキー入力と同じ扱いにする。
      const onConfirm = vi.fn(async () => {});
      const container = mount(askDetails(twoOptions, onConfirm));
      paste('stray');
      press({ name: '3', sequence: '3' });
      expect(container.textContent ?? '').toContain('> ');
      expect(container.textContent ?? '').not.toContain('stray');
    });

    it('keeps a pasted newline out of the row and inside the answer', () => {
      const onConfirm = vi.fn(async () => {});
      const container = mount(askDetails(twoOptions, onConfirm));
      press({ name: '3', sequence: '3' });
      paste('alpha\nbeta');
      press({ name: 'left' });
      // ink's single-line field draws the row the caret sits in, so the split
      // value neither grows this dialog nor detaches its cursor from the caret.
      // 日本語
      // ink 版の 1 行入力欄は、キャレット（文字入力位置）がある行だけを描画する。そのため改行で分かれた値が
      // ダイアログを高くすることも、カーソルがキャレットからずれることもない。
      expect(container.textContent ?? '').not.toContain('alpha');
      expect(container.textContent ?? '').toContain('beta');
      expect(cursorCell(container)).toBe('a');
      press({ name: 'up' });
      // The collapsed row echoes the same window: it stands in for the row the
      // cursor left, so the hidden half of the answer cannot grow the dialog
      // from there either.
      // 日本語
      // 折りたたまれた行も同じ範囲を表示する: カーソルが離れた行の代わりに表示されるので、
      // 答えの隠れた半分がそこからダイアログを高くすることもない。
      expect(container.textContent ?? '').not.toContain('alpha');
      press({ name: 'down' });
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'alpha\nbeta' } },
      );
    });

    it('keeps a long answer inside the width the row has', () => {
      // ink holds this exact field in a TextInput 50 cells wide and one row
      // tall. Without that window a single long paste grows the dialog past the
      // terminal height and pushes the options still to be picked off screen.
      // 日本語
      // ink 版はこの入力欄を幅 50 セル・高さ 1 行の TextInput に収めている。その窓がないと、
      // 長い貼り付け 1 回でダイアログが端末の高さを超え、まだ選ぶべき選択肢が画面外に押し出されてしまう。
      const onConfirm = vi.fn(async () => {});
      const container = mount(askDetails(twoOptions, onConfirm));
      press({ name: '3', sequence: '3' });
      const long = 'x'.repeat(120);
      paste(long);
      expect(container.textContent ?? '').not.toContain('x'.repeat(50));
      expect(container.textContent ?? '').toContain('…');
      // The bound is on the drawing only: the answer keeps every character.
      // 制限は描画だけに掛かる: 回答そのものは全文字を保持する。
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': long } },
      );
    });

    it('draws no bidi override out of the caret cell a paste put one in', () => {
      // stripUnsafeCharacters keeps U+202E, so a bracketed paste can park a
      // RIGHT-TO-LEFT OVERRIDE in the value; drawn raw from the one cell the user
      // is looking at, it rewrites the direction of the rest of the row and the
      // dialog shows an answer that is not the one being submitted.
      // 日本語
      // stripUnsafeCharacters は U+202E を残すので、ブラケットペーストで値に RIGHT-TO-LEFT OVERRIDE
      // （以降の文字を右から左へ表示させる制御文字）を入れられてしまう。ユーザーが見ているカーソルのセルから
      // そのまま描画すると、行の残りの表示方向が書き換わり、実際に送信されるのとは異なる回答が表示されてしまう。
      const onConfirm = vi.fn(async () => {});
      const container = mount(askDetails(twoOptions, onConfirm));
      press({ name: '3', sequence: '3' });
      paste('ab\u202ecd');
      press({ name: 'left' });
      press({ name: 'left' });
      press({ name: 'left' });
      // Sanitising leaves the cell empty, so it draws the blank fallback.
      // 無害化するとセルが空になるので、空白の代替表示が描かれる。
      expect(cursorCell(container)).toBe(' ');
      expect(container.textContent ?? '').not.toContain('\u202e');
      expect(container.textContent ?? '').toContain('ab');
      expect(container.textContent ?? '').toContain('cd');
      // The bound is on the drawing only: the answer keeps every code point.
      // 制限は描画だけに掛かる: 回答そのものはすべてのコードポイントを保持する。
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'ab\u202ecd' } },
      );
    });

    it('keeps the long answer inside the box on a narrow terminal', () => {
      // The inline confirmation spends two columns of margin and two of padding,
      // so at 58 columns the row has 54 and the 7-cell prefix leaves a 47-cell
      // cap. The window draws one cell less than the cap it is handed and spends
      // that cell on the ellipsis, so 45 x's and the marker. Charging only the
      // margin lets the last two cells — the caret cell among them — fall
      // outside the box.
      // 日本語
      // インライン確認は左右の余白に 2 桁、パディングに 2 桁を使うので、58 桁では行に 54 桁あり、
      // 7 セルの接頭辞を除くと上限は 47 セル。窓は渡された上限より 1 セル少なく描き、その 1 セルを省略記号に使うので、
      // x が 45 個と「…」になる。余白だけを計上すると、最後の 2 セル（キャレットのセルを含む）が枠の外にはみ出す。
      mocks.state.dimensions = { width: 58, height: 40 };
      const onConfirm = vi.fn(async () => {});
      const container = mount(askDetails(twoOptions, onConfirm));
      press({ name: '3', sequence: '3' });
      paste('x'.repeat(120));
      expect(container.textContent ?? '').toContain('x'.repeat(45) + '…');
      expect(container.textContent ?? '').not.toContain('x'.repeat(46));
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'x'.repeat(120) } },
      );
    });

    // 【補足】1 バッチで届いた連続入力の文字がすべて取りこぼされず入力欄に入ること。
    it('keeps every character of a burst that shares one batch', () => {
      const onConfirm = vi.fn(async () => {});
      const container = mount(askDetails(twoOptions, onConfirm));
      press({ name: '3', sequence: '3' });
      typeBatched('burst');
      expect(container.textContent ?? '').toContain('> burst');
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'burst' } },
      );
    });

    it('opens the free-text row for the letters that follow its digit in one batch', () => {
      const onConfirm = vi.fn(async () => {});
      const container = mount(askDetails(twoOptions, onConfirm));
      // The digit moves the cursor onto the free-text row and the letters land in
      // the same read, so the row has to own them without a render in between.
      // 日本語
      // 数字でカーソルが自由記述行に移り、その後の文字が同じ読み込みで届く。そのため間に再描画を挟まずに、
      // その行が文字を受け取らなければならない。
      typeBatched('3abc');
      expect(container.textContent ?? '').toContain('> abc');
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'abc' } },
      );
    });

    // 【補足】押しっぱなしの ↓ がバッチで届いても、各行を順に通過して自由記述行まで進み、x を受け付けること。
    it('walks a held arrow key over every row it repeats through', () => {
      const onConfirm = vi.fn(async () => {});
      const container = mount(askDetails(twoOptions, onConfirm));
      pressBatched([
        { name: 'down' },
        { name: 'down' },
        { name: 'down' },
        { name: 'x', sequence: 'x' },
      ]);
      expect(container.textContent ?? '').toContain('> x');
      expect(onConfirm).not.toHaveBeenCalled();
    });

    // 【補足】↓ と Enter が同じバッチで届いたら、移動後の行（B）が確定すること（古い描画の行 A ではなく）。
    it('commits the row the cursor ended on when its Enter shares one batch', () => {
      const onConfirm = vi.fn(async () => {});
      mount(askDetails(twoOptions, onConfirm));
      pressBatched([{ name: 'down' }, { name: 'return', sequence: '\r' }]);
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'B' } },
      );
    });

    // 【補足】複数選択で Space 2 回が同じバッチで届いたら、チェック → 解除と正しく 2 回反転すること。
    // 選択がなくなるので Enter でも送信されない。
    it('unticks an option when both ticks of a burst share one batch', () => {
      const onConfirm = vi.fn(async () => {});
      const container = mount(multiAskDetails(onConfirm));
      press({ name: 'right' });
      press({ name: 'right' });
      pressBatched([
        { name: 'space', sequence: ' ' },
        { name: 'space', sequence: ' ' },
      ]);
      expect(container.textContent ?? '').not.toContain('[✓]');
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).not.toHaveBeenCalled();
    });

    // 【補足】同じバッチで Space（チェック）と Enter が届いたら、チェックした選択肢付きで送信されること。
    it('sends an option ticked in the same batch as its Enter', () => {
      const onConfirm = vi.fn(async () => {});
      mount(askDetails(twoOptions, onConfirm, true));
      pressBatched([
        { name: 'space', sequence: ' ' },
        { name: 'return', sequence: '\r' },
      ]);
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'A' } },
      );
    });

    it('ticks the option an arrow reached in the same batch', () => {
      const onConfirm = vi.fn(async () => {});
      const container = mount(askDetails(twoOptions, onConfirm, true));
      pressBatched([{ name: 'down' }, { name: 'space', sequence: ' ' }]);
      // Held arrow + Space out of one read: the cursor moved to B, and the Space
      // has to follow it instead of re-toggling the row this render drew.
      // 日本語
      // 押しっぱなしの矢印と Space が 1 回の読み込みで届いた: カーソルは B に移ったので、Space はそれに追従すべきで、
      // この描画が描いた行をもう一度切り替えてはならない。
      expect(container.textContent ?? '').toContain('[✓] 2. B');
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'B' } },
      );
    });

    it('answers the free-text row an arrow burst reached in the same read', () => {
      const onConfirm = vi.fn(async () => {});
      mount(askDetails(twoOptions, onConfirm));
      // Off the option list and onto the free-text row, then that row's own
      // character and its Enter, all out of one stdin read: the submit has to
      // follow the cursor the arrows moved, not the one this render drew.
      // 日本語
      // 選択肢一覧を抜けて自由記述行に移り、その行の文字と Enter までが 1 回の stdin 読み込みで届く:
      // 送信は、この描画が描いたカーソルではなく、矢印が動かしたカーソルに従わなければならない。
      pressBatched([
        { name: 'down' },
        { name: 'down' },
        { name: 'x', sequence: 'x' },
        { name: 'return', sequence: '\r' },
      ]);
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'x' } },
      );
    });

    // 【補足】自由記述欄で ← を押してキャレットを途中に移動し、そこに文字を挿入できること。
    it('edits the middle of a typed answer', () => {
      const onConfirm = vi.fn(async () => {});
      const container = mount(askDetails(twoOptions, onConfirm));
      press({ name: '3', sequence: '3' });
      typeChars('abcdef');
      press({ name: 'left' });
      press({ name: 'left' });
      expect(cursorCell(container)).toBe('e');
      typeChars('X');
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'abcdXef' } },
      );
    });

    // 【補足】自由記述欄にフォーカスがある間は ←/→ がキャレット移動に使われ、質問タブの切り替えにはならないこと。
    it('moves the caret instead of the question with the arrows', () => {
      const onConfirm = vi.fn(async () => {});
      const container = mount(multiAskDetails(onConfirm));
      press({ name: '3', sequence: '3' });
      typeChars('ab');
      press({ name: 'left' });
      press({ name: 'left' });
      press({ name: 'right' });
      // the row owns the cursor, so neither arrow reached the tab switch
      // 入力行がカーソルを持っているので、どちらの矢印もタブ切り替えには届かなかった。
      expect(cursorCell(container)).toBe('b');
      expect(container.textContent ?? '').toContain('Pick a deploy target?');
      // 【補足】Enter で回答すると、待ち時間（settleAdvance）の後に次の質問タブへ進む。
      press({ name: 'return', sequence: '\r' });
      expect(container.textContent ?? '').not.toContain('Pick a region?');
      settleAdvance();
      expect(container.textContent ?? '').toContain('Pick a region?');
    });

    // 【補足】自由記述行を離れて戻ると、キャレット位置は値の末尾にリセットされること（ink 版と同じ）。
    it('restarts the caret past the value when the row is selected again', () => {
      const onConfirm = vi.fn(async () => {});
      const container = mount(askDetails(twoOptions, onConfirm));
      press({ name: '3', sequence: '3' });
      typeChars('abc');
      press({ name: 'left' });
      press({ name: 'left' });
      press({ name: 'left' });
      expect(cursorCell(container)).toBe('a');
      // ink mounts this field per selected row, and mounts it at the end of the
      // value it holds, so leaving the row and returning drops that position
      // 日本語
      // ink 版はこの入力欄を選択行ごとにマウントし、保持している値の末尾にキャレットを置いてマウントする。
      // そのため行を離れて戻ると、その位置は失われる。
      press({ name: 'up' });
      press({ name: 'down' });
      typeChars('X');
      expect(container.textContent ?? '').toContain('> abcX');
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'abcX' } },
      );
    });

    // 【補足】自由記述の回答を Enter で確定したとき、タブが 1 つだけ進むこと（2 つ進んで質問を飛ばさないこと）。
    it('advances exactly one tab when a typed answer is committed', () => {
      const onConfirm = vi.fn(async () => {});
      const container = mount(multiAskDetails(onConfirm));
      press({ name: 'return', sequence: '\r' });
      settleAdvance();
      expect(container.textContent ?? '').toContain('Pick a region?');
      press({ name: 'down' });
      press({ name: 'down' });
      typeChars('typed');
      press({ name: 'return', sequence: '\r' });
      settleAdvance();
      // ink mounts a TextInput whose own Enter subscriber fires alongside the
      // dialog's, so one keystroke skips this question entirely.
      // 日本語
      // ink 版では TextInput 自身の Enter 購読者がダイアログの Enter と同時に発火するので、1 回のキー入力で
      // この質問を丸ごと飛ばしてしまう。
      expect(container.textContent ?? '').toContain('Pick channels?');
      expect(onConfirm).not.toHaveBeenCalled();
    });

    // 【補足】待ち時間中（50 ms 経過時点）に同じ質問へ 2 つ目の回答が来ても、タブは 1 つだけ進むこと。
    it('advances one tab when a second answer lands inside the pause', () => {
      const onConfirm = vi.fn(async () => {});
      const container = mount(multiAskDetails(onConfirm));
      press({ name: 'return', sequence: '\r' });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      press({ name: 'down' });
      press({ name: 'return', sequence: '\r' });
      settleAdvance();
      // Both keystrokes answered the first question, so only the pause scheduled
      // by the second one may swap tabs.
      // 日本語
      // どちらのキー入力も 1 問目に答えたので、タブを切り替えてよいのは 2 回目が予約した待ち時間だけ。
      expect(container.textContent ?? '').toContain('Pick a region?');
      expect(container.textContent ?? '').toContain('Deploy ✓');
      expect(onConfirm).not.toHaveBeenCalled();
    });

    // 【補足】待ち時間中にユーザーが手動で → を押してタブを移動した場合、予約されていた自動切り替えで
    // さらに先へ進まないこと。
    it('keeps the question a manual tab move lands on during a pending pause', () => {
      const onConfirm = vi.fn(async () => {});
      const container = mount(multiAskDetails(onConfirm));
      press({ name: 'return', sequence: '\r' });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      // The answer to the first question still has its swap pending, and looking
      // ahead by hand must not have that swap fire one tab further on.
      // 日本語
      // 1 問目の回答による切り替えはまだ予約中で、手動で先を見ても、その切り替えでさらに 1 つ先へ進んではならない。
      press({ name: 'right' });
      settleAdvance();
      expect(container.textContent ?? '').toContain('Pick a region?');
      expect(container.textContent ?? '').not.toContain('Pick channels?');
      expect(onConfirm).not.toHaveBeenCalled();
    });

    // 【補足】複数選択では、チェックした選択肢と自由記述の入力が「, 」で連結されて 1 つの回答になること。
    it('joins the checked options and counts the typed entry on a multi-select', () => {
      const onConfirm = vi.fn(async () => {});
      const container = mount(multiAskDetails(onConfirm));
      press({ name: 'right' });
      press({ name: 'right' });
      expect(container.textContent ?? '').toContain('Pick channels?');
      press({ name: 'space', sequence: ' ' });
      press({ name: 'down' });
      press({ name: 'space', sequence: ' ' });
      press({ name: 'down' });
      typeChars('sms');
      press({ name: 'return', sequence: '\r' });
      settleAdvance();
      expect(container.textContent ?? '').toContain('Notify: mail, chat, sms');
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '2': 'mail, chat, sms' } },
      );
    });

    it('takes the typed entry of the tab the cursor is on, not the one last drawn', () => {
      // The tab move and the Enter that follows it are handled against the render
      // that drew the previous question's empty entry, so the value has to be
      // read from the live tab the way submitCustomRow reads it.
      // 日本語
      // タブ移動とそれに続く Enter は、前の質問の空の入力欄を描いた描画に対して処理される。
      // そのため値は submitCustomRow が読むのと同じように、現在の（live な）タブから読まなければならない。
      const onConfirm = vi.fn(async () => {});
      const container = mount(multiAskDetails(onConfirm));
      press({ name: 'right' });
      press({ name: 'right' });
      press({ name: 'down' });
      press({ name: 'down' });
      typeChars('sms');
      press({ name: 'up' });
      press({ name: 'left' });
      pressBatched([{ name: 'right' }, { name: 'return', sequence: '\r' }]);
      settleAdvance();
      expect(container.textContent ?? '').toContain('Notify: sms');
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '2': 'sms' } },
      );
    });

    it('drops the letter that trails the Enter of the same read', () => {
      // A multi-select's answer is assembled from the field again at submit-all
      // time, so a letter handled after the Enter that already gave the answer
      // would widen it: the read has to stop at its own Enter.
      // 日本語
      // 複数選択の回答は全体送信時に入力欄から組み立て直されるので、すでに回答を確定した Enter の後に
      // 処理された文字があると回答が広がってしまう: 読み込みは自身の Enter で止まらなければならない。
      const onConfirm = vi.fn(async () => {});
      const container = mount(multiAskDetails(onConfirm));
      press({ name: 'right' });
      press({ name: 'right' });
      press({ name: 'down' });
      press({ name: 'down' });
      pressBatched([
        { name: 's', sequence: 's' },
        { name: 'm', sequence: 'm' },
        { name: 's', sequence: 's' },
        { name: 'return', sequence: '\r' },
        { name: 'Z', sequence: 'Z' },
      ]);
      settleAdvance();
      expect(container.textContent ?? '').not.toContain('smsZ');
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '2': 'sms' } },
      );
    });

    it('carries an answer given earlier in the same read into the submit that ends it', () => {
      // The digit only queues the answer, so the Submit tab this same read walks
      // to has to read it from the mirror: the render that armed the handler
      // predates the burst and still reports the question unanswered.
      // 日本語
      // 数字は回答をキューに積むだけなので、同じ読み込みで移動した Submit タブは、それを ref のミラー（最新値の写し）から
      // 読まなければならない。ハンドラを準備した描画はバーストより前のもので、質問はまだ未回答と報告するため。
      const onConfirm = vi.fn(async () => {});
      mount(multiAskDetails(onConfirm));
      pressBatched([
        { name: '1', sequence: '1' },
        { name: 'right' },
        { name: 'right' },
        { name: 'right' },
        { name: 'return', sequence: '\r' },
      ]);
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'staging' } },
      );
    });

    it('counts a typed entry the same read checked and submitted', () => {
      // Typing into a multi-select row is what ticks its box, and the tick is
      // what submitAll asks for. Both land in one read here, so the flag has to
      // be readable before the render that carries it.
      // 日本語
      // 複数選択の行に入力するとそのチェックボックスにチェックが付き、submitAll はそのチェックを条件にする。
      // ここでは両方が 1 回の読み込みで起きるので、そのフラグは、それを反映した描画より前に読める必要がある。
      const onConfirm = vi.fn(async () => {});
      mount(multiAskDetails(onConfirm));
      press({ name: 'right' });
      press({ name: 'right' });
      press({ name: 'down' });
      press({ name: 'down' });
      pressBatched([
        { name: 's', sequence: 's' },
        { name: 'm', sequence: 'm' },
        { name: 's', sequence: 's' },
        { name: 'return', sequence: '\r' },
        // Off the row before the arrow becomes a tab move, as above.
        // 上と同じく、矢印がタブ移動になる前に行から離れる。
        { name: 'up' },
        { name: 'right' },
        { name: 'return', sequence: '\r' },
      ]);
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '2': 'sms' } },
      );
    });

    it('keeps a submitted row closed to the read that follows the submit', () => {
      // The submit's own re-render parks the dialog on the answered tab for the
      // whole pause, with the row still mounted and still focused, so a latch
      // that re-render clears hands the field back to the next read and lets it
      // widen an answer already recorded.
      // 日本語
      // 送信による再描画は、待ち時間の間ずっとダイアログを回答済みのタブに留め、行もマウント・フォーカスされたまま。
      // そのため、その再描画でラッチ（入力を締め切るフラグ）を解除してしまうと、入力欄が次の読み込みに戻され、
      // すでに記録した回答が広がってしまう。
      const onConfirm = vi.fn(async () => {});
      const container = mount(multiAskDetails(onConfirm));
      press({ name: 'right' });
      press({ name: 'right' });
      press({ name: 'down' });
      press({ name: 'down' });
      typeChars('sms');
      press({ name: 'return', sequence: '\r' });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      typeChars('Z');
      settleAdvance();
      expect(container.textContent ?? '').not.toContain('smsZ');
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '2': 'sms' } },
      );
    });

    it('keeps a digit trailing an answer in the same read from replacing it', () => {
      // The field's own latch only reaches its insert branch. An arrow in the
      // same read steps the cursor off the free-text row, so the digit behind it
      // lands on the option branch and answers the question a second time while
      // the pause still holds the row it settled on screen.
      // 日本語
      // 入力欄自身のラッチは挿入処理の分岐にしか効かない。同じ読み込みにある矢印でカーソルが自由記述行から外れると、
      // その後ろの数字は選択肢の分岐に届き、待ち時間がまだ確定した行を画面に保持している間に、質問へ 2 回目の回答をしてしまう。
      const onConfirm = vi.fn(async () => {});
      mount(multiAskDetails(onConfirm));
      press({ name: 'down' });
      press({ name: 'down' });
      typeChars('xyz');
      pressBatched([
        { name: 'return', sequence: '\r' },
        { name: 'up' },
        { name: '1', sequence: '1' },
        { name: 'right' },
        { name: 'right' },
        { name: 'right' },
        { name: 'return', sequence: '\r' },
      ]);
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'xyz' } },
      );
    });

    it('moves the cursor with a digit on a multi-select tab instead of ticking it', () => {
      // On a single-select the digit commits the option it names. On a
      // multi-select it stays ink's cursor move: an answer there is given by
      // Space or by the free-text row, so a digit that also ticked would hand one
      // over that no key asked for.
      // 日本語
      // 単一選択では数字はその番号の選択肢を確定する。複数選択では ink 版と同じくカーソル移動のまま:
      // そこでの回答は Space か自由記述行で行うので、数字でもチェックが付くと、どのキーも求めていない回答を渡すことになる。
      const onConfirm = vi.fn(async () => {});
      const container = mount(multiAskDetails(onConfirm));
      press({ name: 'right' });
      press({ name: 'right' });
      press({ name: '2', sequence: '2' });
      expect(container.textContent ?? '').toContain('❯ [ ] 2. chat');
      expect(container.textContent ?? '').not.toContain('[✓]');
      settleAdvance();
      // Nothing was answered, so the pause has no tab to swap to.
      // 何も回答していないので、待ち時間が切り替えるべきタブもない。
      expect(container.textContent ?? '').toContain('Pick channels?');
      expect(onConfirm).not.toHaveBeenCalled();
    });

    it('holds a tick the same read trails a multi-select answer with', () => {
      // A multi-select answer is rebuilt from its ticked boxes at submit, so a
      // Space behind the Enter changes an answer already given: the pause still
      // holds the question the Enter settled.
      // 日本語
      // 複数選択の回答は送信時にチェック済みのボックスから組み立て直されるので、Enter の後ろの Space は
      // すでに出した回答を変えてしまう: 待ち時間の間は Enter が確定した質問を保持している。
      const onConfirm = vi.fn(async () => {});
      mount(multiAskDetails(onConfirm));
      press({ name: 'right' });
      press({ name: 'right' });
      press({ name: 'space', sequence: ' ' });
      press({ name: 'down' });
      press({ name: 'down' });
      typeChars('sms');
      pressBatched([
        { name: 'return', sequence: '\r' },
        { name: 'up' },
        { name: 'space', sequence: ' ' },
        { name: 'right' },
        { name: 'return', sequence: '\r' },
      ]);
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '2': 'mail, sms' } },
      );
    });

    it('drops the letters of a burst that moved to another tab', () => {
      // The free-text field re-seeds its buffer during render, so the letters
      // after a tab move in the same read would append to the question that
      // render drew and store it under the tab the burst reached.
      // 日本語
      // 自由記述欄は描画中にバッファを再初期化するので、同じ読み込みでタブ移動の後に来た文字は、
      // その描画が描いた質問に追記され、バーストが到達したタブの回答として保存されてしまう。
      const onConfirm = vi.fn(async () => {});
      const container = mount(multiAskDetails(onConfirm));
      press({ name: 'down' });
      press({ name: 'down' });
      typeChars('ab');
      // The row owns ←/→ for in-field caret movement, so the cursor has to be
      // off it before the arrow becomes a tab move.
      // 日本語
      // 入力行は欄内のキャレット移動に ←/→ を使うので、矢印がタブ移動になる前にカーソルを行から外す必要がある。
      press({ name: 'up' });
      pressBatched([
        { name: 'right' },
        { name: 'down' },
        { name: 'down' },
        { name: 'x', sequence: 'x' },
      ]);
      expect(container.textContent ?? '').not.toContain('abx');
      // The row the burst ended on belongs to the tab it reached, and '> ' is
      // drawn only by that field, so this is that field and not an option row.
      // 日本語
      // バーストが最後に止まった行は到達先のタブのもので、'> ' はその入力欄だけが描くので、
      // ここで見ているのはその入力欄であって選択肢の行ではない。
      expect(container.textContent ?? '').not.toContain('> x');
      press({ name: 'return', sequence: '\r' });
      press({ name: 'up' });
      press({ name: 'left' });
      press({ name: 'down' });
      press({ name: 'down' });
      expect(container.textContent ?? '').toContain('> ab');
      // The storage half: the burst's Enter answered nothing, so the review tab
      // still lists the question the burst landed on as open.
      // 日本語
      // 保存側の確認: バーストの Enter は何も回答していないので、確認タブにはバーストが到達した質問が未回答のまま並ぶ。
      press({ name: 'up' });
      press({ name: 'right' });
      press({ name: 'right' });
      press({ name: 'right' });
      expect(container.textContent ?? '').toContain('Region: (not answered)');
    });

    it('drops a paste that trails the keys of one read onto another tab', () => {
      // One stdin read carries both: the arrows move the live cursor onto
      // another question's free-text row while the paste handler still sees the
      // render that drew this one, and the write path files under the live tab.
      // Left unguarded, one question's half-typed answer is concatenated with
      // the paste and submitted as another question's.
      // 日本語
      // 1 回の stdin 読み込みに両方が含まれる: 矢印は現在のカーソルを別の質問の自由記述行へ動かすが、
      // 貼り付けハンドラはまだこの行を描いた描画を見ており、書き込み処理は現在のタブに保存する。
      // 防がないと、ある質問の書きかけの回答に貼り付けが連結され、別の質問の回答として送信されてしまう。
      const onConfirm = vi.fn(async () => {});
      const container = mount(multiAskDetails(onConfirm));
      press({ name: 'down' });
      press({ name: 'down' });
      typeChars('ab');
      act(() => {
        // The row owns ←/→ for in-field caret movement, so the ↑ that leaves it
        // has to be part of the same read for the arrows to become tab moves.
        // 日本語
        // 入力行は欄内のキャレット移動に ←/→ を使うので、矢印をタブ移動にするには、行を離れる ↑ も同じ読み込みに含める必要がある。
        const keys = [
          { name: 'up' },
          { name: 'right' },
          { name: 'down' },
          { name: 'down' },
        ];
        for (const key of keys) {
          for (const handler of mocks.state.keyboardHandlers) handler(key);
        }
        for (const handler of mocks.state.pasteHandlers) {
          handler({
            bytes: new TextEncoder().encode('xyz'),
            preventDefault: () => {},
          });
        }
      });
      expect(container.textContent ?? '').not.toContain('abxyz');
      press({ name: 'up' });
      press({ name: 'right' });
      press({ name: 'right' });
      expect(container.textContent ?? '').toContain('Region: (not answered)');
    });

    it('drops a paste that trails an answer the pause is still holding', () => {
      // The row the answer came from stays drawn and focused for ink's 150 ms
      // pause, so a paste in that window would widen an answer already
      // recorded — here a multi-select box whose ticks made the answer.
      // 日本語
      // 回答元の行は ink 版の 150 ms の待ち時間の間も描画・フォーカスされたままなので、その間の貼り付けは
      // すでに記録した回答を広げてしまう。ここでは、チェックで回答を作った複数選択の欄が対象。
      const onConfirm = vi.fn(async () => {});
      const container = mount(multiAskDetails(onConfirm));
      press({ name: 'right' });
      press({ name: 'right' });
      press({ name: 'space', sequence: ' ' });
      press({ name: 'return', sequence: '\r' });
      press({ name: 'down' });
      press({ name: 'down' });
      paste('xyz');
      settleAdvance();
      expect(container.textContent ?? '').toContain('Notify: mail');
      expect(container.textContent ?? '').not.toContain('mail, xyz');
    });

    it('drops the keystrokes that trail an answer the pause is still holding', () => {
      // The same window as the paste above, reached by typing: the field is still
      // drawn and focused, and a multi-select answer is recomputed from the typed
      // value, so letters accepted here widen an answer Enter already recorded.
      // 日本語
      // 上の貼り付けと同じ時間帯に、タイピングで到達するケース: 入力欄はまだ描画・フォーカスされており、
      // 複数選択の回答は入力値から再計算されるので、ここで受け付けた文字は Enter がすでに記録した回答を広げてしまう。
      const onConfirm = vi.fn(async () => {});
      const container = mount(multiAskDetails(onConfirm));
      press({ name: 'right' });
      press({ name: 'right' });
      press({ name: 'space', sequence: ' ' });
      press({ name: 'return', sequence: '\r' });
      press({ name: 'down' });
      press({ name: 'down' });
      typeChars('xyz');
      settleAdvance();
      expect(container.textContent ?? '').toContain('Notify: mail');
      expect(container.textContent ?? '').not.toContain('mail, xyz');
    });

    it('keeps a free-text row editable whose submit the pause rejected', () => {
      // Nothing was recorded, so the row has not submitted and the letters
      // trailing that Enter in the same read still belong to it. Latched
      // anyway, the row would swallow them and the answer the user comes back
      // to give is the shorter one.
      // 日本語
      // 何も記録されていないので行は送信済みではなく、同じ読み込みでその Enter の後に来た文字はまだその行のもの。
      // それでもラッチしてしまうと、行がその文字を飲み込み、ユーザーが戻ってきて送る回答は短いものになってしまう。
      // 【補足】最初の Enter で 1 問目に回答し、その待ち時間中に自由記述行へ移って foo + Enter を送ると、
      // その Enter は待ち時間に拒否される（記録されない）。続く bar も入力欄に残り、
      // 最終的に foobar が 1 問目の回答として送信されることを確認する。
      const onConfirm = vi.fn(async () => {});
      const container = mount(multiAskDetails(onConfirm));
      pressBatched([
        { name: 'return', sequence: '\r' },
        { name: 'down' },
        { name: 'down' },
        { name: 'f', sequence: 'f' },
        { name: 'o', sequence: 'o' },
        { name: 'o', sequence: 'o' },
        { name: 'return', sequence: '\r' },
        { name: 'b', sequence: 'b' },
        { name: 'a', sequence: 'a' },
        { name: 'r', sequence: 'r' },
      ]);
      settleAdvance();
      press({ name: 'left' });
      press({ name: 'down' });
      press({ name: 'down' });
      expect(container.textContent ?? '').toContain('foobar');
      press({ name: 'return', sequence: '\r' });
      settleAdvance();
      press({ name: 'right' });
      press({ name: 'right' });
      press({ name: 'right' });
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { '0': 'foobar' } },
      );
    });

    // 【補足】Submit タブで全回答（未回答は "(not answered)"）が一覧表示され、2 行目（Cancel）を選ぶとキャンセルで確定すること。
    it('reviews every answer on the Submit tab and cancels from its second row', () => {
      const onConfirm = vi.fn(async () => {});
      const container = mount(multiAskDetails(onConfirm));
      press({ name: 'return', sequence: '\r' });
      settleAdvance();
      press({ name: 'right' });
      press({ name: 'right' });
      const text = container.textContent ?? '';
      expect(text).toContain('Your answers:');
      expect(text).toContain('Deploy: staging');
      expect(text).toContain('Region: (not answered)');
      press({ name: 'down' });
      press({ name: 'return', sequence: '\r' });
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.Cancel,
        undefined,
      );
    });
  });

  // 【補足】MCP ツールの確認では、ink 版と同じ質問文と「MCP Server: / Tool:」のラベル付き本文が表示されること。
  it('renders the ink question line and labeled body for MCP confirmations', () => {
    const { container } = render(
      <OpenTuiToolConfirmation
        call={{
          callId: 'call-1',
          name: 'mcp__external-context__context_remember',
          confirmationDetails: {
            type: 'mcp',
            title: 'Confirm MCP Tool Execution',
            serverName: 'external-context',
            toolName: 'context_remember',
            toolDisplayName: 'Context Remember',
            onConfirm: onConfirmNoop,
          },
        }}
        config={trustedConfig}
        onSettled={() => {}}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain(
      'Allow execution of MCP tool "context_remember" from server "external-context"?',
    );
    expect(text).toContain('MCP Server: external-context');
    expect(text).toContain('Tool: context_remember');
  });

  // 【補足】exec 確認で、番号付きの選択肢と、付与される許可範囲（'touch *'）が実際に表示されること。
  it('renders the exec question line and numbered, scoped options', () => {
    const { container } = render(
      <OpenTuiToolConfirmation
        call={{
          callId: 'call-1',
          name: 'run_shell_command',
          confirmationDetails: {
            ...execDetails(),
            rootCommand: 'touch',
            command: 'touch marker',
            permissionRules: ['Bash(touch *)'],
          },
        }}
        config={trustedConfig}
        onSettled={() => {}}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain("Allow execution of: 'touch'?");
    // Numbered rows, and the scope the user is actually granting.
    // 番号付きの行と、ユーザーが実際に付与する範囲が表示される。
    expect(text).toContain('1.');
    expect(text).toContain('4.');
    expect(text).toContain(
      "Always allow run 'touch *' commands in this project",
    );
    expect(text).toContain('No, suggest changes (esc)');
  });

  // 【補足】信頼されていないフォルダでは、描画結果にも「Always allow」行が一切出ないこと（関数単体テストの UI 版）。
  it('never renders the always-allow rows in an untrusted folder', () => {
    const { container } = render(
      <OpenTuiToolConfirmation
        call={{
          callId: 'call-1',
          name: 'run_shell_command',
          confirmationDetails: {
            ...execDetails(),
            permissionRules: ['Bash(touch *)'],
          },
        }}
        config={fakeConfig(false)}
        onSettled={() => {}}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('Yes, allow once');
    expect(text).not.toContain('Always allow');
  });

  // 【補足】info 型（フックなどからの汎用確認）で本文が長いとき、先頭だけ表示して残りを
  // 「... last N lines hidden ...」と示し、ctrl-s で末尾側を展開表示できること。
  it('keeps the head of a long info body and expands it on ctrl-s', () => {
    const lines = [
      'BODY_TOP',
      ...Array.from(
        { length: 24 },
        (_, index) => `body-line-${index.toString().padStart(2, '0')}`,
      ),
      'BODY_TAIL',
    ];
    const { container } = render(
      <OpenTuiToolConfirmation
        call={{
          callId: 'call-1',
          name: 'hook_gate',
          confirmationDetails: {
            type: 'info',
            title: 'Save this content?',
            prompt: lines.join('\n'),
            onConfirm: onConfirmNoop,
          },
        }}
        config={trustedConfig}
        onSettled={() => {}}
      />,
    );
    const collapsed = container.textContent ?? '';
    expect(collapsed).toContain('BODY_TOP');
    expect(collapsed).toContain('... last 7 lines hidden ...');
    expect(collapsed).toContain('Press ctrl-s to show more lines');
    expect(collapsed).not.toContain('BODY_TAIL');

    press({ name: 's', ctrl: true });
    const expanded = container.textContent ?? '';
    expect(expanded).toContain('BODY_TAIL');
    // The expanded tail window (20 rows at height 40) still drops 6 of the
    // 26 rows, and the label is the only trace of them on the alt screen.
    // A tail window hides the HEAD rows, so the label says "first" (R5-1).
    // 日本語
    // 展開時の末尾ウィンドウ（高さ 40 で 20 行）でも 26 行のうち 6 行は表示されず、代替画面（alt screen）上では
    // このラベルだけがその痕跡になる。末尾ウィンドウは先頭（HEAD）側の行を隠すので、ラベルは「first」になる（R5-1）。
    expect(expanded).toContain('... first 6 lines hidden ...');
    expect(expanded).not.toContain('Press ctrl-s to show more lines');
  });

  // 【補足】すでに収まっている本文に ctrl-s を押しても何も変わらないこと。
  it('ignores ctrl-s on a body that already fits', () => {
    // At height 24 the expanded tail window caps at 4 rows — smaller than
    // this fitting body — so ctrl-s must do nothing instead of dropping the
    // head rows.
    // 日本語
    // 高さ 24 では展開時の末尾ウィンドウは 4 行までで、収まっているこの本文より小さい。
    // そのため ctrl-s は先頭行を落とすのではなく、何もしてはならない。
    mocks.state.dimensions = { width: 110, height: 24 };
    const lines = Array.from(
      { length: 17 },
      (_, index) => `SHORT_BODY_${index.toString().padStart(2, '0')}`,
    );
    const { container } = render(
      <OpenTuiToolConfirmation
        call={{
          callId: 'call-1',
          name: 'hook_gate',
          confirmationDetails: {
            type: 'info',
            title: 'Approve this call?',
            prompt: lines.join('\n'),
            onConfirm: onConfirmNoop,
          },
        }}
        config={trustedConfig}
        onSettled={() => {}}
      />,
    );
    expect(container.textContent).toContain('SHORT_BODY_00');

    press({ name: 's', ctrl: true });
    expect(container.textContent).toContain('SHORT_BODY_00');
    expect(container.textContent).toContain('SHORT_BODY_16');
  });

  // 【補足】改行のない 1 行の巨大な JSON でも、行数ではなく折り返し後の高さで上限を掛けること。
  it('caps a single-line JSON payload by its wrapped height', () => {
    const prompt =
      'Save this exact content to the bound Mem0 repository memory?\n' +
      JSON.stringify(`CONFIRM_TOP ${'x'.repeat(3000)} CONFIRM_TAIL`);
    const { container } = render(
      <OpenTuiToolConfirmation
        call={{
          callId: 'call-1',
          name: 'hook_gate',
          confirmationDetails: {
            type: 'info',
            title: 'Save this content?',
            prompt,
            renderPromptAsPlainText: true,
            onConfirm: onConfirmNoop,
          },
        }}
        config={trustedConfig}
        onSettled={() => {}}
      />,
    );
    const collapsed = container.textContent ?? '';
    expect(collapsed).toContain('CONFIRM_TOP');
    expect(collapsed).toContain('lines hidden');
    expect(collapsed).toContain('Press ctrl-s to show more lines');
    expect(collapsed).not.toContain('CONFIRM_TAIL');

    press({ name: 's', ctrl: true });
    const expanded = container.textContent ?? '';
    // The expanded tail window surfaces the end of the payload (the alt-screen
    // viewport has no scrollback, so the tail must be on screen); the rows it
    // still drops are labeled, not silently discarded.
    // 日本語
    // 展開時の末尾ウィンドウはペイロードの末尾を表示する（代替画面のビューポートにはスクロールバックがないので、
    // 末尾は画面上に出ている必要がある）。それでも表示しきれない行は黙って捨てずにラベルで示す。
    expect(expanded).toContain('CONFIRM_TAIL');
    expect(expanded).toMatch(/first \d+ lines hidden/);
    expect(expanded).not.toContain('Press ctrl-s to show more lines');
  });

  it('keeps the collapsed view when expansion would show fewer rows', () => {
    // At height 24 the expanded tail window caps at 4 rows while the collapsed
    // head keeps 19 — expansion would strictly shrink the view, so ctrl-s
    // must not engage even though the body overflows.
    // 日本語
    // 高さ 24 では展開時の末尾ウィンドウが 4 行なのに対し、折りたたみ時の先頭表示は 19 行を保つ。
    // 展開すると表示が確実に小さくなるので、本文がはみ出していても ctrl-s を有効にしてはならない。
    mocks.state.dimensions = { width: 110, height: 24 };
    const lines = Array.from(
      { length: 30 },
      (_, index) => `OVERFLOW_LINE_${index.toString().padStart(2, '0')}`,
    );
    const { container } = render(
      <OpenTuiToolConfirmation
        call={{
          callId: 'call-1',
          name: 'hook_gate',
          confirmationDetails: {
            type: 'info',
            title: 'Approve this call?',
            prompt: lines.join('\n'),
            onConfirm: onConfirmNoop,
          },
        }}
        config={trustedConfig}
        onSettled={() => {}}
      />,
    );
    expect(container.textContent).toContain('OVERFLOW_LINE_00');
    // The handler refuses ctrl-s here, so the hint must not be offered —
    // a box may not advertise lines the key cannot reveal (R5-2).
    // 日本語
    // ここではハンドラが ctrl-s を拒否するので、ヒントも出してはならない。
    // キーで表示できない行があるかのように案内してはいけない（R5-2）。
    expect(container.textContent).not.toContain(
      'Press ctrl-s to show more lines',
    );

    press({ name: 's', ctrl: true });
    expect(container.textContent).toContain('OVERFLOW_LINE_00');
    expect(container.textContent).toContain('lines hidden');
  });
});

// 【補足】プロジェクトのフック（.qwen/settings 等に定義されたシェルスクリプト）を実行してよいか承認するダイアログのテスト。
// lines は承認対象のフック一覧の表示行。
describe('OpenTuiProjectHooksApprovalDialog', () => {
  const lines = Array.from({ length: 30 }, (_, i) => `Stop  hook-${i}.sh`);

  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.dimensions = { width: 110, height: 40 };
  });

  // 【補足】Esc → DISMISS（保留）、Enter → APPROVE（先頭行）、↓ + Enter → REJECT が、onSelect にちょうど 1 回渡ること。
  it.each([
    ['escape', [{ name: 'escape' }], ProjectHooksApprovalChoice.DISMISS],
    [
      'enter',
      [{ name: 'return', sequence: '\r' }],
      ProjectHooksApprovalChoice.APPROVE,
    ],
    [
      'down + enter',
      [{ name: 'down' }, { name: 'return', sequence: '\r' }],
      ProjectHooksApprovalChoice.REJECT,
    ],
  ])('maps %s to its choice', (_name, keys, expected) => {
    const onSelect = vi.fn();
    render(
      <OpenTuiProjectHooksApprovalDialog lines={lines} onSelect={onSelect} />,
    );
    for (const key of keys) {
      act(() => {
        for (const handler of mocks.state.keyboardHandlers) handler(key);
      });
    }
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(expected);
  });

  // 【補足】一覧の表示行数は端末全体の高さ（40）ではなく、ダイアログに割り当てられた領域の高さ（20）で計算されること。
  // 同じ計算関数 layoutProjectHooksLines の結果と、実際に描画された行（先頭 2 桁インデントの span）を比較する。
  it('budgets the list by the dialog region, not the terminal height', () => {
    const view = render(
      <OpenTuiProjectHooksApprovalDialog
        lines={lines}
        availableTerminalHeight={20}
        onSelect={vi.fn()}
      />,
    );
    const header = [
      PROJECT_HOOKS_DIALOG_TITLE,
      PROJECT_HOOKS_DIALOG_DESCRIPTION,
    ];
    const rows = (height: number) =>
      layoutProjectHooksLines(lines, header, 110, height);
    expect(rows(20)).not.toEqual(rows(40));
    const rendered = Array.from(view.container.querySelectorAll('span'))
      .map((span) => span.textContent ?? '')
      .filter((text) => text.startsWith('  '))
      .map((text) => text.slice(2));
    expect(rendered).toEqual(rows(20));
  });
});
