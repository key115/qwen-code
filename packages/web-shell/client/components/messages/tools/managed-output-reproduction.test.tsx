// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../../i18n';
import { ShellToolOutput } from './ShellToolOutput';
import { managedEventsToMessages } from '../../managed/managed-session-messages';

// 【補足】このファイルの役割: Managed セッション（サーバー側で実行されるエージェント）のイベントを
// managed/managed-session-messages.ts の managedEventsToMessages() でメッセージに変換し、その
// シェルツールを ShellToolOutput.tsx で描画したときの表示不具合を再現・回帰防止するテスト。
// - 対象の不具合: ツール開始/完了イベントだけで出力も終了コードも無い場合に、中身が空の
//   「Execution details」折りたたみ欄が表示されてしまう問題。
// - 先頭の `@vitest-environment jsdom` は、このファイルだけブラウザ風 DOM 環境で実行する指定。

// 【補足】各テスト後に React のルートをアンマウントし、DOM から container を取り除く後始末。
// これが無いと前のテストの描画結果が document.body に残り、次のテストの検証を汚染する。

let root: Root | undefined;
let container: HTMLDivElement | undefined;
afterEach(() => {
  if (root) act(() => root?.unmount());
  container?.remove();
});

// 【補足】開始（at=1000ms）と完了（at=5000ms）のイベントだけを持つツール呼び出しを描画し、
// 1. 経過時間 "4s" が表示される
// 2. 出力が無い旨の文言（shell.result.unavailable）が表示される
// 3. 中身の無い「Execution details」（summary 要素）は表示されない
// ことを確認する。managedEventsToMessages の第 2 引数は出力が切り詰められたときに付けるラベル。
it('does not render empty execution details when the Managed tool only has elapsed time', () => {
  const messages = managedEventsToMessages(
    [
      {
        id: 1,
        at: 1000,
        type: 'tool_started',
        sessionId: 'managed-repro',
        turnId: 'turn-1',
        data: {
          itemId: 'item-1',
          toolCallId: 'call-1',
          toolName: 'run_shell_command',
        },
      },
      {
        id: 2,
        at: 5000,
        type: 'tool_completed',
        sessionId: 'managed-repro',
        turnId: 'turn-1',
        data: {
          itemId: 'item-1',
          toolCallId: 'call-1',
          toolName: 'run_shell_command',
        },
      },
    ],
    '[truncated]',
  );
  const message = messages[0];
  expect(message.role).toBe('tool_group');
  // 【補足】この if は TypeScript の型の絞り込み（narrowing）用。Message はユニオン型なので、
  // role を確認した後でないと message.tools にアクセスできない（Java の instanceof＋キャストに近い）。
  if (message.role !== 'tool_group') throw new Error('Missing tool group');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  // 【補足】act() は React の状態更新・描画を確定させてから次の行へ進むためのテスト用ヘルパー。
  act(() => {
    root?.render(
      <I18nProvider language="en">
        <ShellToolOutput tool={message.tools[0]} />
      </I18nProvider>,
    );
  });
  expect(container.textContent).toContain('4s');
  expect(container.textContent).toContain(
    'Output is unavailable for this tool call.',
  );
  expect(
    [...container.querySelectorAll('summary')].map((node) => node.textContent),
  ).not.toContain('Execution details');
});
