// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReactNode } from 'react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WorkspaceRenameDialog } from './WorkspaceRenameDialog';

// 【補足】このファイルの役割: WorkspaceRenameDialog.tsx（サイドバーのワークスペース表示名を変更するダイアログ）
// の単体テスト。React Testing Library を使わず、react-dom の createRoot で jsdom 上の div に直接描画し、
// DOM を querySelector で調べる素朴な方式で検証している。呼び出し元の WorkspaceSection.tsx は
// onSubmit で受け取った名前（null は「表示名を消してフォルダー名に戻す」）をデーモンへ送る。
//
// 【補足】IS_REACT_ACT_ENVIRONMENT = true は「act() でテストしている環境だ」と React に伝えるフラグ。
// これが無いと act() 使用時に警告が出る。act() は state 更新や effect の実行を完了させてから検証に進むための関数。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】テスト用のワークスペース（表示名 'API'、フォルダーは /tmp/qwen-api-service）。
const workspace: DaemonWorkspaceCapability = {
  id: 'ws-api',
  cwd: '/tmp/qwen-api-service',
  displayName: 'API',
  primary: false,
  trusted: true,
};

let root: Root;
let container: HTMLDivElement;

// 【補足】各テストごとに新しいコンテナ div と React ルートを作り、終了時にアンマウントして片付ける（テスト間の干渉防止）。
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

// 【補足】翻訳を参照するコンポーネントなので、英語指定の I18nProvider で包んで描画する。
async function render(node: ReactNode): Promise<void> {
  await act(async () => {
    root.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
}

// 【補足】表示名の入力欄を取得する。ダイアログはポータル経由で body 直下に描画される可能性があるので document.body から探す。
// `element!` は非 null アサーション（TypeScript に「null ではない」と伝えるだけで、実行時チェックは無い）。
function input(): HTMLInputElement {
  const element = document.body.querySelector<HTMLInputElement>(
    '#workspace-display-name',
  );
  expect(element).not.toBeNull();
  return element!;
}

// 【補足】保存（submit）ボタンを取得する。複数あれば最後のもの（ダイアログ内のボタン）を使う。
function saveButton(): HTMLButtonElement {
  const button = Array.from(
    document.body.querySelectorAll<HTMLButtonElement>('button[type="submit"]'),
  ).at(-1);
  expect(button).toBeDefined();
  return button!;
}

// 【補足】入力欄に文字を打ち込んだのと同じ状態を作る。React は value のセッターを独自に差し替えて変更を追跡しているため、
// 1) HTMLInputElement.prototype 本来の value セッターで値を書き換え、2) input イベントを発火させる、
// という手順を踏まないと React の onChange が呼ばれない（element.value = ... だけでは React が変化に気付かない）。
async function type(value: string): Promise<void> {
  await act(async () => {
    const element = input();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!;
    setter.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

// 【補足】フォームの submit イベントを直接発火させて送信を模倣する（ボタンが無効でもフォーム側の検証が働くかを確認できる）。
async function submit(): Promise<void> {
  await act(async () => {
    input().form!.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
  });
}

describe('WorkspaceRenameDialog', () => {
  // 【補足】初期値が現在の表示名、プレースホルダーがフォルダー名であること、変更が無い間は保存できないこと、
  // 入力の前後の空白は取り除かれて onSubmit に渡ることを確認する。
  it('starts from the current display name and disables save until it changes', async () => {
    const onSubmit = vi.fn();
    await render(
      <WorkspaceRenameDialog
        workspace={workspace}
        busy={false}
        onSubmit={onSubmit}
        onClose={vi.fn()}
      />,
    );
    expect(input().value).toBe('API');
    expect(input().placeholder).toBe('qwen-api-service');
    expect(saveButton().disabled).toBe(true);
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    await type('  Payments API  ');
    expect(saveButton().disabled).toBe(false);
    await submit();
    expect(onSubmit).toHaveBeenCalledWith('Payments API');
  });

  // 【補足】空白だけにして送信すると null が渡ること（＝表示名を削除し、フォルダー名表示に戻す意味）を確認する。
  it('submits null when the name is cleared so the folder name shows again', async () => {
    const onSubmit = vi.fn();
    await render(
      <WorkspaceRenameDialog
        workspace={workspace}
        busy={false}
        onSubmit={onSubmit}
        onClose={vi.fn()}
      />,
    );
    await type('   ');
    await submit();
    expect(onSubmit).toHaveBeenCalledWith(null);
  });

  // 【補足】入力の最大長がデーモン側の上限（256 文字）と一致し、既存の長い名前（100 文字）も編集できることを確認する。
  it('accepts names up to the daemon cap so a long name can still be edited', async () => {
    const longName = 'x'.repeat(100);
    await render(
      <WorkspaceRenameDialog
        workspace={{ ...workspace, displayName: longName }}
        busy={false}
        onSubmit={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(input().value).toBe(longName);
    expect(input().maxLength).toBe(256);
  });

  // 【補足】送信中（busy）は、名前が変更済みでも保存ボタンが無効になることを確認する（二重送信の防止）。
  it('keeps save disabled while busy even when the name changed', async () => {
    const onSubmit = vi.fn();
    const props = { workspace, onSubmit, onClose: vi.fn() };
    await render(<WorkspaceRenameDialog {...props} busy={false} />);
    await type('Payments API');
    expect(saveButton().disabled).toBe(false);
    // Same element tree, so the typed name survives the busy flip.
    // （同じ要素ツリーのまま再描画するので、busy が切り替わっても入力済みの名前は保持される。）
    await render(<WorkspaceRenameDialog {...props} busy />);
    expect(input().value).toBe('Payments API');
    expect(saveButton().disabled).toBe(true);
  });

  // 【補足】送信中は Escape キーでダイアログが閉じない（処理途中で閉じて結果を見失わない）こと、
  // 処理が終われば Escape で閉じられることを確認する。
  it('swallows Escape while busy and closes once idle', async () => {
    const onClose = vi.fn();
    const props = { workspace, onSubmit: vi.fn(), onClose };
    await render(<WorkspaceRenameDialog {...props} busy />);
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();
    await render(<WorkspaceRenameDialog {...props} busy={false} />);
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    // DialogShell routes Escape through more than one listener; the contract
    // here is only that it reaches onClose once the dialog is idle.
    //
    // 日本語
    // DialogShell は Escape を複数のリスナー経由で処理するため、ここで保証するのは
    // 「ダイアログが待機状態なら onClose に届く」ことだけ（呼び出し回数は問わない）。
    expect(onClose).toHaveBeenCalled();
  });

  // 【補足】ANSI エスケープシーケンス（'\u001b[31m' = 文字を赤くする制御文字）などの制御文字を含む名前は、
  // デーモンに送る前に弾かれ、role="alert" のエラーメッセージが出て保存できないことを確認する。
  // 端末表示を乱す文字列が保存されるのを防ぐための検証。正しい名前に直すとエラーが消える。
  it('rejects control characters before they reach the daemon', async () => {
    const onSubmit = vi.fn();
    await render(
      <WorkspaceRenameDialog
        workspace={workspace}
        busy={false}
        onSubmit={onSubmit}
        onClose={vi.fn()}
      />,
    );
    await type('Bad \u001b[31mname');
    expect(saveButton().disabled).toBe(true);
    expect(document.body.querySelector('[role="alert"]')?.textContent).toBe(
      'Names cannot contain control characters.',
    );
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    await type('Good name');
    expect(saveButton().disabled).toBe(false);
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
  });

  // 【補足】送信中は入力欄と保存ボタンの両方が無効化され、フォーム全体が操作できなくなることを確認する。
  it('locks the form while busy', async () => {
    const onSubmit = vi.fn();
    await render(
      <WorkspaceRenameDialog
        workspace={{ ...workspace, displayName: undefined }}
        busy
        onSubmit={onSubmit}
        onClose={vi.fn()}
      />,
    );
    expect(input().disabled).toBe(true);
    expect(saveButton().disabled).toBe(true);
  });
});
