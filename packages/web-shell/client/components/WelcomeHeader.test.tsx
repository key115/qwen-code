// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { BrandProvider } from '../brandContext';
import { I18nProvider } from '../i18n';
import { WelcomeHeader } from './WelcomeHeader';

// 【補足】このファイルの役割: WelcomeHeader（会話開始前の歓迎ヘッダー）が BrandProvider（client/brandContext.tsx）で
// 設定されたブランド名をタイトルに使い、未設定や空文字のときは組み込み名「Qwen Code」に戻ることを検証する。
// 埋め込み先アプリが独自ブランド名で Web Shell を表示できる機能（ホワイトラベル）の回帰テスト。

// 【補足】ブランド表示に関係しない必須 props の固定値。
const BASE_PROPS = {
  version: '1.2.3',
  cwd: '/tmp/project',
  currentModel: 'qwen',
  currentMode: 'default',
};

let root: Root;
let container: HTMLDivElement;

// 【補足】英語ロケールで描画するヘルパー。name が undefined なら BrandProvider に空オブジェクト（ブランド未設定）を渡す。
function renderHeader(name?: string) {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <BrandProvider value={name === undefined ? {} : { name }}>
          <WelcomeHeader {...BASE_PROPS} />
        </BrandProvider>
      </I18nProvider>,
    );
  });
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('WelcomeHeader brand', () => {
  // 【補足】ブランド名が設定されていればそれを表示し、組み込み名は出さないこと。
  it('renders the configured brand name as the welcome title', () => {
    renderHeader('QiuQiu Code');

    expect(container.textContent).toContain('QiuQiu Code');
    expect(container.textContent).not.toContain('Qwen Code');
  });

  // 【補足】ブランド未設定時は組み込み名にフォールバックすること。
  it('renders the built-in name when no brand is configured', () => {
    renderHeader();

    expect(container.textContent).toContain('Qwen Code');
  });

  // 【補足】空文字のブランド名も「未設定」とみなし、空のタイトルにならないこと。
  it('renders the built-in name for an empty brand name', () => {
    renderHeader('');

    expect(container.textContent).toContain('Qwen Code');
  });
});
