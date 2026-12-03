// @vitest-environment jsdom
/**
 * Regression tests for issue #9485: the Web Shell can be served over plain
 * HTTP from a non-loopback host, where the async Clipboard API is not
 * exposed. writeClipboardText must fall back to the legacy execCommand path.
 *
 * 日本語
 * issue #9485 の回帰テスト: Web Shell はループバック（localhost）以外のホストから素の HTTP で
 * 配信されることがあり、その環境では非同期の Clipboard API（navigator.clipboard）が公開されない。
 * writeClipboardText は、そのとき旧来の document.execCommand('copy') 方式に切り替えなければならない。
 *
 * 【補足】このファイルの役割: utils/clipboard.ts の writeClipboardText() の単体テスト。
 * ブラウザは「安全なコンテキスト（secure context: HTTPS か localhost）」でしか navigator.clipboard を
 * 提供しない。フォールバックでは一時的な <textarea> を DOM に追加 → 文字列を入れて選択 →
 * execCommand('copy') → textarea を削除 → 元の要素へフォーカスを戻す、という手順を踏む。
 * テストでは navigator.clipboard と document.execCommand をモックに差し替え、各経路を検証する。
 * フォーカス中のダイアログ（role="dialog"/"menu"）や Shadow DOM 内では textarea をその中に置く必要がある
 * （外に置くとフォーカストラップに阻まれ選択できない）ため、その配置もテストしている。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeClipboardText } from './clipboard';

describe('writeClipboardText (issue #9485)', () => {
  let clipboardDescriptor: PropertyDescriptor | undefined;
  let originalExecCommand: Document['execCommand'] | undefined;
  let copiedValue: string | null = null;

  // 【補足】テストごとに差し替えた navigator.clipboard・document.execCommand を元に戻し、
  // 残った DOM も消す。グローバルオブジェクトを書き換えるテストなので、戻し忘れると後続テストが壊れる。
  afterEach(() => {
    if (clipboardDescriptor) {
      Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
      clipboardDescriptor = undefined;
    } else {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
    if (originalExecCommand !== undefined) {
      document.execCommand = originalExecCommand;
      originalExecCommand = undefined;
    }
    copiedValue = null;
    document.body.innerHTML = '';
  });

  // 【補足】navigator.clipboard をモックの writeText を持つオブジェクトに差し替える。
  // navigator.clipboard は読み取り専用プロパティなので、代入ではなく Object.defineProperty で上書きする。
  const captureClipboard = () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    clipboardDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      'clipboard',
    );
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    return writeText;
  };

  const captureExecCommand = () => {
    const execCommand = vi.fn().mockImplementation((command: string) => {
      // Mirror a real copy: the fallback selects a temporary textarea that
      // must hold the requested text — capture it so tests can assert the
      // value assignment itself, not just that execCommand ran.
      // （訳）本物のコピーを模倣する: フォールバックは一時的な textarea を選択し、その中に
      // 要求された文字列が入っていなければならない。それを記録し、execCommand が呼ばれたことだけでなく
      // 値の代入そのものをテストで検証できるようにする。
      if (command === 'copy') {
        copiedValue = document.querySelector('textarea')?.value ?? null;
      }
      return command === 'copy' && copiedValue !== null;
    });
    originalExecCommand = document.execCommand;
    document.execCommand = execCommand;
    return execCommand;
  };

  it('prefers the async Clipboard API when available', async () => {
    const writeText = captureClipboard();
    const execCommand = captureExecCommand();

    await writeClipboardText('hello');

    expect(writeText).toHaveBeenCalledWith('hello');
    expect(execCommand).not.toHaveBeenCalled();
  });

  it('invokes writeText synchronously in the caller tick', () => {
    const writeText = captureClipboard();

    // Deliberately not awaited: click handlers and the table copy tests
    // assert on the spy in the same tick as the click, so writeText must be
    // called before any async deferral (no permission pre-query).
    // （訳）意図的に await しない: クリック処理や表コピーのテストは、クリックと同じティック（同期処理の
    // 区切り）でスパイを検証するので、writeText は非同期の待ちより前に呼ばれなければならない
    // （事前に権限を問い合わせる処理を挟まない）。
    // 【補足】ブラウザはユーザー操作（クリック）の直後でないとクリップボード書き込みを拒否することがあるため、
    // await を挟んでユーザー操作との関連が切れないようにする意味もある【推測】。
    void writeClipboardText('sync dispatch');

    expect(writeText).toHaveBeenCalledWith('sync dispatch');
  });

  it('falls back to execCommand when the Clipboard API is missing', async () => {
    delete (navigator as { clipboard?: unknown }).clipboard;
    const execCommand = captureExecCommand();

    await writeClipboardText('hello fallback');

    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(copiedValue).toBe('hello fallback');
  });

  it.each(['dialog', 'menu'])(
    'appends the fallback textarea inside a focused %s',
    async (role) => {
      delete (navigator as { clipboard?: unknown }).clipboard;
      const dialog = document.createElement('div');
      dialog.setAttribute('role', role);
      const copyButton = document.createElement('button');
      dialog.appendChild(copyButton);
      document.body.appendChild(dialog);
      copyButton.focus();

      let textareaParent: string | null = null;
      originalExecCommand = document.execCommand;
      document.execCommand = vi.fn().mockImplementation((command: string) => {
        const textarea = document.querySelector('textarea');
        textareaParent = textarea?.parentElement?.getAttribute('role') ?? null;
        return command === 'copy' && textarea !== null;
      });

      await writeClipboardText('inside dialog');

      expect(textareaParent).toBe(role);
      expect(document.querySelector('textarea')).toBeNull();
    },
  );

  // 【補足】フォールバックは textarea を選択するためにフォーカスを奪う。コピー後に入力欄などへ
  // フォーカスを戻さないと、ユーザーがそのまま入力を続けられなくなる。
  it('restores focus to the previously focused element after the fallback', async () => {
    delete (navigator as { clipboard?: unknown }).clipboard;
    captureExecCommand();
    const composer = document.createElement('textarea');
    composer.setAttribute('data-testid', 'composer');
    document.body.appendChild(composer);
    composer.focus();

    await writeClipboardText('hello fallback');

    expect(document.activeElement).toBe(composer);
  });
  // 【補足】Shadow DOM 内のダイアログにフォーカスがある場合も、textarea はそのダイアログ内に置かれ、
  // 選択範囲の文字列が正しく、コピー後はボタンにフォーカスが戻り、textarea が片付くことを確認する。
  it.each(['dialog', 'menu'])(
    'keeps the fallback inside a focused ShadowRoot %s',
    async (role) => {
      delete (navigator as { clipboard?: unknown }).clipboard;
      const host = document.createElement('div');
      document.body.append(host);
      const shadow = host.attachShadow({ mode: 'open' });
      const dialog = document.createElement('div');
      dialog.setAttribute('role', role);
      const button = document.createElement('button');
      dialog.append(button);
      shadow.append(dialog);
      button.focus();
      let parent: HTMLElement | null = null;
      originalExecCommand = document.execCommand;
      document.execCommand = vi.fn(() => {
        const textarea = shadow.querySelector('textarea');
        parent = textarea?.parentElement ?? null;
        copiedValue =
          textarea?.value.slice(
            textarea.selectionStart,
            textarea.selectionEnd,
          ) ?? null;
        return !!textarea;
      });
      await writeClipboardText('shadow copy');
      expect(parent).toBe(dialog);
      expect(copiedValue).toBe('shadow copy');
      expect(shadow.activeElement).toBe(button);
      expect(shadow.querySelector('textarea')).toBeNull();
    },
  );

  it('cleans up the temporary textarea after a fallback copy', async () => {
    delete (navigator as { clipboard?: unknown }).clipboard;
    captureExecCommand();

    await writeClipboardText('hello fallback');

    expect(document.querySelector('textarea')).toBeNull();
  });

  it('falls back to execCommand when the Clipboard API rejects', async () => {
    clipboardDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      'clipboard',
    );
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn().mockRejectedValue(new Error('denied')),
      },
    });
    const execCommand = captureExecCommand();

    await writeClipboardText('hello fallback');

    expect(execCommand).toHaveBeenCalledWith('copy');
  });

  // 【補足】どちらの方式も使えないときは、「secure context（HTTPS）で開いてください」のように
  // 利用者が対処できるメッセージで reject する。
  it('rejects with an actionable error when no mechanism works', async () => {
    delete (navigator as { clipboard?: unknown }).clipboard;
    originalExecCommand = document.execCommand;
    document.execCommand = vi.fn().mockReturnValue(false);

    await expect(writeClipboardText('hello')).rejects.toThrow(
      /secure context/i,
    );
  });
  // 【補足】入れ子の Shadow DOM の奥にあるボタンから、シャドウ境界を越えて外側（document 側）の
  // ダイアログを見つけ、そこに textarea を置けること、コピー後に最も内側のボタンへフォーカスを戻せることを確認する。
  it('finds a host dialog across nested ShadowRoots and restores the inner button', async () => {
    delete (navigator as { clipboard?: unknown }).clipboard;
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const host = document.createElement('div');
    dialog.append(host);
    document.body.append(dialog);
    const outer = host.attachShadow({ mode: 'open' });
    const innerHost = document.createElement('div');
    outer.append(innerHost);
    const inner = innerHost.attachShadow({ mode: 'open' });
    const button = document.createElement('button');
    inner.append(button);
    button.focus();
    let parent: HTMLElement | null = null;
    originalExecCommand = document.execCommand;
    document.execCommand = vi.fn(() => {
      const textarea = document.querySelector('textarea');
      textarea?.focus();
      expect(document.activeElement).toBe(textarea);
      parent = textarea?.parentElement ?? null;
      copiedValue =
        textarea?.value.slice(textarea.selectionStart, textarea.selectionEnd) ??
        null;
      return !!textarea;
    });
    await writeClipboardText('host dialog copy');
    expect(parent).toBe(dialog);
    expect(copiedValue).toBe('host dialog copy');
    expect(inner.activeElement).toBe(button);
    expect(document.querySelector('textarea')).toBeNull();
  });
});
