/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import type { LocalFilesStatus } from '../local-files/useLocalFilesBridge';
import {
  LocalFilesPanel,
  type LocalFilesPanelProps,
} from './LocalFilesControl';

// 【補足】このファイルの役割: ローカルファイル接続ポップオーバーの中身 LocalFilesPanel（LocalFilesPanel.tsx。
// ここでは LocalFilesControl.tsx の再エクスポート経由で import）の表示テスト。
// LocalFilesPanel は status（phase と blocker の組み合わせ）を受け取って文言・ボタンを出し分けるだけの
// 表示専用コンポーネントなので、通信のモックは不要で、props を変えて描画結果を確認する。
// 検証の柱は 3 つ:
//   1. degradation matrix: 使えない環境（非セキュアコンテキスト、クロスオリジン iframe、非対応ブラウザ等）
//      ごとに理由と次の一手を正しく案内するか。中国語訳の欠落も全状態で確認する。
//   2. affordances: 各 phase で「接続」「切断」「再接続」等のボタンが出る / 出ないこと。
//   3. usability affordances: 任意 props（ディレクトリ変更、新規セッション、コマンドのコピー等）の出し分け。
// テスト名の (R3-15) 等は過去のレビュー指摘番号と思われる【推測】。

// 【補足】React に act() を使うテスト環境であると伝えるフラグ（act 外の状態更新を警告させる）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】パネルに渡すコールバック群。mount() が vi.fn() で作って返し、クリックで呼ばれたかを検証に使う。
interface Handlers {
  onConnect: () => void;
  onDisconnect: () => void;
  onOpenInNewTab: () => void;
}

// 【補足】指定の status と表示言語でパネルを描画し、スパイ化したハンドラーを返すヘルパー。
function mount(
  status: LocalFilesStatus,
  language: 'en' | 'zh-CN' = 'en',
): Handlers {
  const handlers: Handlers = {
    onConnect: vi.fn(),
    onDisconnect: vi.fn(),
    onOpenInNewTab: vi.fn(),
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <LocalFilesPanel status={status} {...handlers} />
      </I18nProvider>,
    );
  });
  return handlers;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

// 【補足】検索用の小さなヘルパー: 表示テキスト全体 / 全ボタン / 表示文字列が一致するボタン。
// buttonByLabel は見つからなければ undefined を返すので「ボタンが無いこと」の検証にも使える。
function text(): string {
  return container?.textContent ?? '';
}

function buttons(): HTMLButtonElement[] {
  return Array.from(container?.querySelectorAll('button') ?? []);
}

function buttonByLabel(label: string): HTMLButtonElement | undefined {
  return buttons().find((button) => button.textContent?.trim() === label);
}

// 【補足】「この環境では使えない」各ケースの表示（劣化表示の対応表 = degradation matrix）を検証する。
// File System Access API は HTTPS / localhost（セキュアコンテキスト）かつトップレベル文脈でしか使えないため、
// どの条件で使えないのかと回避策をユーザーに伝える必要がある。
describe('LocalFilesPanel degradation matrix', () => {
  // 【補足】非セキュアなオリジン（例: http://192.168.x.x）では理由と SSH トンネル案内を出し、ボタンは一切出さない。
  it('explains an insecure origin and offers no connect path', () => {
    mount({ phase: 'unavailable', blocker: 'insecure-context' });
    expect(text()).toContain('not a secure context');
    expect(text()).toContain('SSH');
    expect(buttonByLabel('Connect a directory…')).toBeUndefined();
    expect(buttons()).toHaveLength(0);
  });

  // 【補足】別オリジンの iframe 内ではディレクトリ選択ダイアログが使えないため、
  // 「新しいタブで開く」ボタンを出し、押すと onOpenInNewTab が呼ばれることを確認する。
  it('offers to open a top-level tab when framed cross-origin', () => {
    const handlers = mount({
      phase: 'unavailable',
      blocker: 'cross-origin-frame',
    });
    expect(text()).toContain('cross-origin frame');
    const open = buttonByLabel('Open in a new tab');
    expect(open).toBeDefined();
    act(() => {
      open!.click();
    });
    expect(handlers.onOpenInNewTab).toHaveBeenCalledOnce();
  });

  // 【補足】ブラウザが showDirectoryPicker を持たない（Firefox / Safari 等）場合、必要な API 名と
  // 対応ブラウザ（Chrome / Edge）を明示すること。
  it('names the browser requirement when the picker is missing', () => {
    mount({ phase: 'unavailable', blocker: 'unsupported-browser' });
    expect(text()).toContain('File System Access API');
    expect(text()).toContain('Chrome or Edge');
  });

  // 【補足】中国語 UI で翻訳キー（'localFiles.' で始まる生のキー）がそのまま画面に出ないことを確認する。
  it('never renders a raw i18n key in Chinese', () => {
    mount({ phase: 'unavailable', blocker: 'insecure-context' }, 'zh-CN');
    // Messages is Record<string, MessageValue>, so a missing zh key falls back
    // to the raw key rather than failing — only rendering catches it.
    // Messages の型は Record<string, MessageValue>（任意キーを許す辞書型）なので、中国語のキーが欠けても
    // 型エラーにならず生のキー文字列にフォールバックする。実際に描画して初めて検出できる。
    expect(text()).not.toContain('localFiles.');
    expect(text()).toContain('安全上下文');
    expect(text()).toContain('当前环境不可用');
  });

  // A missing zh key degrades silently to the EN string (messages[key] ??
  // EN[key] ?? key), and nothing in the type system enforces that EN and ZH
  // stay in sync — so every state this panel can render is checked in
  // Chinese against its actual zh string.
  //
  // 日本語
  // 中国語キーが欠けていても英語文字列へ黙って劣化する（messages[key] ?? EN[key] ?? key）うえ、
  // 英語と中国語の辞書が同期していることを型システムは保証しない。そのため、このパネルが描画しうる
  // すべての状態を、中国語 UI で実際の中国語文字列と突き合わせて確認する。
  // 【補足】it.each の各行は [テスト名に埋め込むラベル, 渡す status, 画面に含まれるべき中国語文字列の配列]。
  // ジェネリクス <[string, LocalFilesStatus, string[]]> で各行のタプル型を明示している。
  it.each<[string, LocalFilesStatus, string[]]>([
    ['idle', { phase: 'idle', blocker: null }, ['未连接']],
    [
      'needs-gesture',
      { phase: 'needs-gesture', blocker: null, rootName: 'd' },
      ['需要重新连接'],
    ],
    [
      'needs-session',
      { phase: 'needs-session', blocker: null, rootName: 'd' },
      ['等待会话'],
    ],
    [
      'held-elsewhere',
      { phase: 'held-elsewhere', blocker: null },
      ['已在其他标签页连接'],
    ],
    ['connecting', { phase: 'connecting', blocker: null }, ['连接中']],
    ['registering', { phase: 'registering', blocker: null }, ['注册中']],
    [
      'reconnecting',
      { phase: 'reconnecting', blocker: null, message: 'x' },
      ['重连中'],
    ],
    [
      'connected',
      { phase: 'connected', blocker: null, rootName: 'd', toolCount: 4 },
      ['已连接'],
    ],
    [
      'failed',
      { phase: 'failed', blocker: null, message: 'boom' },
      ['连接失败'],
    ],
    [
      'unavailable/insecure',
      { phase: 'unavailable', blocker: 'insecure-context' },
      ['安全上下文'],
    ],
    [
      'unavailable/cross-origin',
      { phase: 'unavailable', blocker: 'cross-origin-frame' },
      ['跨源 iframe'],
    ],
    [
      'unavailable/unsupported',
      { phase: 'unavailable', blocker: 'unsupported-browser' },
      ['当前浏览器没有'],
    ],
    [
      'unavailable/workspace-ineligible',
      { phase: 'unavailable', blocker: 'workspace-ineligible' },
      ['该会话的工作区不能托管本地目录'],
    ],
    [
      'unavailable/workspace-resolving',
      { phase: 'unavailable', blocker: 'workspace-resolving' },
      // Every string this render emits, including the transient status
      // line: t() falls back to English silently, so the blocker sentence
      // alone would pass with a half-English panel.
      // 一時的な状態表示の行も含め、この描画が出すすべての文字列を確認する: t() は黙って英語に
      // フォールバックするため、ブロッカー説明文だけを見ると半分英語のパネルでも合格してしまう。
      ['尚不能确定该会话所属的工作区', '解析中…'],
    ],
    [
      'unavailable/unsupported-daemon',
      { phase: 'unavailable', blocker: 'unsupported-daemon' },
      ['该 daemon 未启用客户端文件桥'],
    ],
  ])('renders %s fully translated', (_label, status, zh) => {
    mount(status, 'zh-CN');
    expect(text()).not.toContain('localFiles.');
    for (const line of zh) {
      expect(text()).toContain(line);
    }
  });

  it.each([
    ['workspace-resolving'],
    ['workspace-ineligible'],
    ['unsupported-daemon'],
  ])('keeps revoke reachable for %s with a stored grant', (blocker) => {
    // Disconnect is the only store.clear() caller: a withheld entry that
    // names its stored grant must keep the affordance, not just the copy.
    // 保存済みの許可（grant: IndexedDB に保存したディレクトリハンドル）を消す store.clear() を呼ぶのは
    // 「切断（Disconnect）」だけ。使えない状態でも保存済み許可の名前を表示するなら、説明文だけでなく
    // それを取り消す操作も残さなければならない。
    // 【補足】接続ボタンは出さず、切断ボタンとディレクトリ名（rootName）は出ることを確認する。
    mount({
      phase: 'unavailable',
      blocker: blocker as LocalFilesStatus['blocker'],
      rootName: 'ai_coding',
    });
    expect(buttonByLabel('Disconnect')).toBeDefined();
    expect(buttonByLabel('Connect a directory…')).toBeUndefined();
    expect(text()).toContain('ai_coding');
  });

  it('presents the resolving blocker as transient, not permanent', () => {
    mount({ phase: 'unavailable', blocker: 'workspace-resolving' });
    // The one transient blocker must not pair its copy with the permanent
    // "Unavailable here" header, and must show progress instead.
    // 唯一の一時的なブロッカー（workspace-resolving = ワークスペース解決中）は、恒久的な
    // 「ここでは使えません」見出しと組み合わせてはならず、代わりに進行中表示（スピナー）を出す。
    expect(container?.querySelector('[data-slot="spinner"]')).not.toBeNull();
    expect(text()).toContain('Resolving…');
    expect(text()).not.toContain('Unavailable here');
    expect(buttons()).toHaveLength(0);
  });
});

// 【補足】利用可能な環境で、接続状態（phase）ごとに出すボタンと文言が正しいかを検証する。
describe('LocalFilesPanel affordances', () => {
  // 【補足】未接続（idle）では「ディレクトリを接続…」だけを出し、押すと onConnect が呼ばれる。
  it('offers to connect when idle', () => {
    const handlers = mount({ phase: 'idle', blocker: null });
    const connect = buttonByLabel('Connect a directory…');
    expect(connect).toBeDefined();
    expect(buttonByLabel('Disconnect')).toBeUndefined();
    act(() => {
      connect!.click();
    });
    expect(handlers.onConnect).toHaveBeenCalledOnce();
  });

  // 【補足】ブラウザは再読み込み後、保存済みハンドルの権限再取得にユーザー操作（クリック = gesture）を要求する。
  // その状態（needs-gesture）ではボタン文言を「再接続」にし、対象ディレクトリ名を示す。
  it('labels the click as a reconnect when a stored grant needs a gesture', () => {
    mount({ phase: 'needs-gesture', blocker: null, rootName: 'ai_coding' });
    expect(buttonByLabel('Reconnect')).toBeDefined();
    expect(buttonByLabel('Connect a directory…')).toBeUndefined();
    expect(text()).toContain('ai_coding');
  });

  // 【補足】セッション未開始（needs-session）では「先にセッションを開始して」と案内しつつ、
  // ディレクトリ許可の付与（接続）は先にできるようにしておく。
  it('explains that a session is required, and still lets the grant be made', () => {
    mount({ phase: 'needs-session', blocker: null, rootName: 'ai_coding' });
    expect(text()).toContain('Start a session first');
    expect(buttonByLabel('Connect a directory…')).toBeDefined();
    // The grant exists, so it must be releasable.
    // 許可は既に存在するので、解除（切断）できなければならない。
    expect(buttonByLabel('Disconnect')).toBeDefined();
  });

  // 【補足】接続中は、接続ディレクトリ名とエージェントに公開しているツール数（toolCount）を表示する。
  it('shows the bound directory and tool count when connected, with no connect button', () => {
    mount({
      phase: 'connected',
      blocker: null,
      rootName: 'ai_coding',
      toolCount: 4,
    });
    expect(text()).toContain('Connected');
    expect(text()).toContain('ai_coding');
    expect(text()).toContain('4 tools');
    expect(buttonByLabel('Connect a directory…')).toBeUndefined();
    expect(buttonByLabel('Disconnect')).toBeDefined();
  });

  // 【補足】ブリッジは 1 つのタブだけが持つ。別タブが接続中（held-elsewhere）なら、その旨を伝えるだけで
  // 横取りする接続ボタンは出さない。
  it('reports another tab owning the bridge without offering to steal it', () => {
    mount({ phase: 'held-elsewhere', blocker: null });
    expect(text()).toContain('Connected in another tab');
    expect(buttonByLabel('Connect a directory…')).toBeUndefined();
  });

  // 【補足】接続処理の途中（registering = デーモンへのツール登録中）でも「切断」で中止できること。
  it('lets the user cancel an in-flight connection', () => {
    mount({ phase: 'registering', blocker: null });
    expect(text()).toContain('Registering…');
    expect(buttonByLabel('Connect a directory…')).toBeUndefined();
    expect(buttonByLabel('Disconnect')).toBeDefined();
  });

  // 【補足】失敗時は理由（message）を role="alert" の要素で示し、接続ボタンで再挑戦できること。
  it('surfaces the failure reason and offers to try again', () => {
    mount({
      phase: 'failed',
      blocker: null,
      message: 'No live ACP channel after 6 attempt(s)',
    });
    const alert = container?.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('No live ACP channel');
    expect(buttonByLabel('Connect a directory…')).toBeDefined();
  });

  // 【補足】「切断」クリックで onDisconnect だけが呼ばれ、onConnect は呼ばれないこと。
  it('disconnects and reports the click', () => {
    const handlers = mount({
      phase: 'connected',
      blocker: null,
      rootName: 'ai_coding',
      toolCount: 4,
    });
    act(() => {
      buttonByLabel('Disconnect')!.click();
    });
    expect(handlers.onDisconnect).toHaveBeenCalledOnce();
    expect(handlers.onConnect).not.toHaveBeenCalled();
  });
});

// 【補足】任意 props（呼び出し側が渡したときだけ機能が出る操作）の出し分けを検証する。
// デーモン版（LocalFilesControl.tsx）と Managed 版（ManagedLocalFilesControl.tsx）で渡す props が異なるため、
// 「渡されたときだけ出す」「渡されても該当 phase 以外では出さない」の両方を確認している。
describe('LocalFilesPanel usability affordances', () => {
  // 【補足】mount() の拡張版。Partial<LocalFilesPanelProps>（全プロパティを省略可能にした型）で
  // 追加 props を受け取り、基本ハンドラーの後に展開して上書き・追加する。
  function mountExtra(
    status: LocalFilesStatus,
    extra: Partial<LocalFilesPanelProps> = {},
    language: 'en' | 'zh-CN' = 'en',
  ): void {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const handlers = {
      onConnect: vi.fn(),
      onDisconnect: vi.fn(),
      onOpenInNewTab: vi.fn(),
    };
    act(() => {
      root!.render(
        <I18nProvider language={language}>
          <LocalFilesPanel status={status} {...handlers} {...extra} />
        </I18nProvider>,
      );
    });
  }

  const connected: LocalFilesStatus = {
    phase: 'connected',
    blocker: null,
    rootName: 'ai_coding',
    toolCount: 4,
  };

  // 【補足】接続中かつ onChangeDirectory が渡されたときに「ディレクトリを変更…」を出し、押すと呼ばれる。
  // 別タブ所有中や、prop が無い場合は出さない（下の 2 テスト）。
  it('offers change directory only while connected and fires the prop', () => {
    const onChangeDirectory = vi.fn();
    mountExtra(connected, { onChangeDirectory });
    const button = buttonByLabel('Change directory…');
    expect(button).toBeDefined();
    act(() => {
      button!.click();
    });
    expect(onChangeDirectory).toHaveBeenCalledOnce();
  });

  it('does not offer change directory when another tab owns the bridge', () => {
    mountExtra(
      { phase: 'held-elsewhere', blocker: null, rootName: 'ai_coding' },
      { onChangeDirectory: vi.fn() },
    );
    expect(buttonByLabel('Change directory…')).toBeUndefined();
  });

  it('omits change directory when the host does not provide it', () => {
    mountExtra(connected);
    expect(buttonByLabel('Change directory…')).toBeUndefined();
  });

  // 【補足】接続先セッション名（sessionName）の行は、接続中かつ名前が分かるときだけ出す。
  it('names the bound session when connected', () => {
    mountExtra(connected, { sessionName: 'My task' });
    expect(text()).toContain('Session');
    expect(text()).toContain('My task');
  });

  it('omits the session row when no name is known', () => {
    mountExtra(connected);
    expect(text()).not.toContain('Session');
  });

  // 【補足】「新規セッション」ボタンは needs-session 状態かつ onNewSession が渡されたときだけ出す。
  it('offers new session in needs-session and fires the prop', () => {
    const onNewSession = vi.fn();
    mountExtra({ phase: 'needs-session', blocker: null }, { onNewSession });
    const button = buttonByLabel('New session');
    expect(button).toBeDefined();
    act(() => {
      button!.click();
    });
    expect(onNewSession).toHaveBeenCalledOnce();
  });

  it('omits new session when the host does not provide it', () => {
    mountExtra({ phase: 'needs-session', blocker: null });
    expect(buttonByLabel('New session')).toBeUndefined();
  });

  it('omits new session outside needs-session even when provided (R4-4)', () => {
    mountExtra(connected, { onNewSession: vi.fn() });
    expect(buttonByLabel('New session')).toBeUndefined();
  });

  it('omits the session row outside connected even when named (R4-4)', () => {
    mountExtra(
      { phase: 'needs-session', blocker: null, rootName: 'ai_coding' },
      { sessionName: 'My task' },
    );
    expect(text()).not.toContain('Session');
    expect(text()).not.toContain('My task');
  });

  it('keeps a substitutable port in the port-less insecure instruction (R4-1)', () => {
    // The Managed surface renders this blocker with no tunnel command and no
    // port; pointing at bare http://localhost would land on port 80 where
    // nothing serves the shell.
    // Managed 版の画面は、このブロッカーをトンネルコマンドもポート番号もなしで描画する。素の
    // http://localhost を案内すると 80 番ポートに繋がってしまい、そこではシェルは提供されていない。
    // 【補足】そのため利用者が自分で置き換えられる `<port>` プレースホルダーを残すことを確認する。
    mountExtra({ phase: 'unavailable', blocker: 'insecure-context' });
    expect(text()).toContain('http://localhost:<port>');
  });

  // 【補足】失敗時のボタン文言: 保存済みの許可（rootName あり）があれば「Retry（同じディレクトリで再試行）」、
  // 無ければ「ディレクトリを接続…（新規に選ぶ）」になる。
  it('labels a failed bridge with a stored grant as Retry', () => {
    mountExtra({
      phase: 'failed',
      blocker: null,
      rootName: 'ai_coding',
      message: 'boom',
    });
    expect(buttonByLabel('Retry')).toBeDefined();
    expect(buttonByLabel('Connect a directory…')).toBeUndefined();
  });

  it('keeps Connect a directory for a failed bridge without a grant', () => {
    mountExtra({ phase: 'failed', blocker: null, message: 'boom' });
    expect(buttonByLabel('Connect a directory…')).toBeDefined();
    expect(buttonByLabel('Retry')).toBeUndefined();
  });

  // 【補足】デーモンがクライアントファイル用の逆方向チャネル（WebSocket 経由のクライアント MCP）を
  // 有効にしていない場合、それを有効にした起動コマンドをコピーできるボタンを出す。
  it('copies the daemon startup command for unsupported-daemon', () => {
    const onCopyCommand = vi.fn();
    mountExtra(
      { phase: 'unavailable', blocker: 'unsupported-daemon' },
      { onCopyCommand },
    );
    const button = buttonByLabel('Copy startup command');
    expect(button).toBeDefined();
    act(() => {
      button!.click();
    });
    // Pin the literal, not the exported constant (R1-12): a command that does
    // not enable the reverse channel must make this go red.
    // エクスポートされた定数ではなく文字列リテラルそのもので固定する（R1-12）: 逆方向チャネルを
    // 有効にしないコマンドに変わったら、このテストが失敗（赤）にならなければならない。
    expect(onCopyCommand).toHaveBeenCalledWith(
      'QWEN_SERVE_CLIENT_MCP_OVER_WS=1 qwen serve',
    );
  });

  it('copies the platform-specific startup command when provided (R5-3)', () => {
    const onCopyCommand = vi.fn();
    mountExtra(
      { phase: 'unavailable', blocker: 'unsupported-daemon' },
      {
        onCopyCommand,
        daemonCommand: '$env:QWEN_SERVE_CLIENT_MCP_OVER_WS=1; qwen serve',
      },
    );
    act(() => {
      buttonByLabel('Copy startup command')!.click();
    });
    // PowerShell cannot parse the POSIX env-prefix form.
    // PowerShell は POSIX 形式の「VAR=1 command」という環境変数前置きを解釈できない。
    // 【補足】そのため Windows 向けには daemonCommand prop で $env: 形式を渡し、それがそのままコピーされることを確認する。
    expect(onCopyCommand).toHaveBeenCalledWith(
      '$env:QWEN_SERVE_CLIENT_MCP_OVER_WS=1; qwen serve',
    );
  });

  // 【補足】非セキュアコンテキストでは、ssh -L でローカルポートをデーモンへ転送し http://localhost で
  // 開き直す（localhost はセキュアコンテキスト扱い）のが回避策。そのコマンドが渡されたときだけコピーボタンを出す。
  it('copies the tunnel command for insecure-context when provided', () => {
    const onCopyCommand = vi.fn();
    const tunnelCommand = 'ssh -L 4170:localhost:4170 daemon.example';
    mountExtra(
      { phase: 'unavailable', blocker: 'insecure-context' },
      { onCopyCommand, tunnelCommand },
    );
    const button = buttonByLabel('Copy SSH tunnel command');
    expect(button).toBeDefined();
    act(() => {
      button!.click();
    });
    expect(onCopyCommand).toHaveBeenCalledWith(tunnelCommand);
  });

  it('renders no tunnel copy button without a command', () => {
    mountExtra(
      { phase: 'unavailable', blocker: 'insecure-context' },
      { onCopyCommand: vi.fn() },
    );
    expect(buttonByLabel('Copy SSH tunnel command')).toBeUndefined();
  });

  it('names the local tunnel port in the instruction (R3-15)', () => {
    // With the privileged-port clamp the command's only 'localhost' token is
    // the REMOTE side; the instruction must name the local bind to open.
    // 特権ポート（1024 未満）を避けるためのポート補正があると、コマンド中の 'localhost' はリモート側
    // （例: ssh -L 8080:localhost:80 の localhost:80）を指すだけになる。案内文は開くべき
    // ローカル側のポート（ここでは 8080）を明示しなければならない。
    mountExtra(
      { phase: 'unavailable', blocker: 'insecure-context' },
      {
        onCopyCommand: vi.fn(),
        tunnelCommand: 'ssh -L 8080:localhost:80 host',
        tunnelLocalPort: 8080,
      },
    );
    expect(text()).toContain('not a secure context');
    expect(text()).toContain('http://localhost:8080');
  });

  it('names the local tunnel port in Chinese (R3-15)', () => {
    mountExtra(
      { phase: 'unavailable', blocker: 'insecure-context' },
      {
        onCopyCommand: vi.fn(),
        tunnelCommand: 'ssh -L 8080:localhost:80 host',
        tunnelLocalPort: 8080,
      },
      'zh-CN',
    );
    expect(text()).not.toContain('localFiles.');
    expect(text()).toContain('安全上下文');
    expect(text()).toContain('http://localhost:8080');
  });

  // 【補足】onCopyCommand が渡されなければコピーボタンは出さない（コピー手段を持たない呼び出し側向け）。
  it('renders no copy buttons when the host provides no copy handler', () => {
    mountExtra({ phase: 'unavailable', blocker: 'unsupported-daemon' });
    expect(buttonByLabel('Copy startup command')).toBeUndefined();
  });

  it('states the next step for an ineligible workspace', () => {
    mountExtra({ phase: 'unavailable', blocker: 'workspace-ineligible' });
    expect(text()).toContain('trusted, regular workspace');
  });

  // 【補足】以下 3 テストは、追加された操作（ディレクトリ変更・セッション行・新規セッション・コピー）の
  // 文言が中国語 UI で翻訳キーのまま出ず、正しく訳されていることを確認する。
  it('renders the new affordances fully translated in Chinese', () => {
    const onCopyCommand = vi.fn();
    mountExtra(
      connected,
      {
        onChangeDirectory: vi.fn(),
        sessionName: '我的任务',
        onCopyCommand,
      },
      'zh-CN',
    );
    expect(text()).not.toContain('localFiles.');
    expect(text()).toContain('更换目录…');
    expect(text()).toContain('会话');
    expect(text()).toContain('我的任务');
  });

  it('renders the new-session and retry affordances in Chinese', () => {
    mountExtra(
      { phase: 'needs-session', blocker: null },
      { onNewSession: vi.fn() },
      'zh-CN',
    );
    expect(text()).not.toContain('localFiles.');
    expect(text()).toContain('新建会话');
  });

  it('renders the copy buttons in Chinese', () => {
    mountExtra(
      { phase: 'unavailable', blocker: 'unsupported-daemon' },
      { onCopyCommand: vi.fn() },
      'zh-CN',
    );
    expect(text()).not.toContain('localFiles.');
    expect(text()).toContain('复制启动命令');
  });
});
