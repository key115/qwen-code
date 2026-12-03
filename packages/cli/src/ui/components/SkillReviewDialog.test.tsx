/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 自動生成スキル（auto-skill）のレビューダイアログ SkillReviewDialog
// （packages/cli/src/ui/components/SkillReviewDialog.tsx、DialogManager.tsx から表示）のテスト。
// エージェント（モデル）が会話から自動生成し、一時領域に置いた（staged）SKILL.md を 1 件ずつ表示し、
// ユーザーが「残す（keep）/ 捨てる（discard）/ 全部残す / 全部捨てる / 自動生成を止める（turnOff）」を選ぶ。
// 検証の観点:
// 1. 選択肢の構成と、各選択で呼ばれるコールバック（onAccept / onReject / onClose / onDismiss）
// 2. SKILL.md のインラインプレビュー: モデル生成ファイルに紛れ込んだ ANSI エスケープや制御文字を
//    無害な文字列に置き換える（端末の画面消去などの攻撃を防ぐ）、巨大ファイルを全部読まない、
//    折り返し後の行数で高さを制限する
// 3. `o` キーでのエディター起動と、保存後のプレビュー再読み込み（ファイル監視含む）
// 4. turnOff 選択時の設定保存と、保存失敗時の扱い
import { render as inkRender } from 'ink-testing-library';
import { Box } from 'ink';
import stripAnsi from 'strip-ansi';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { useSettings } from '../contexts/SettingsContext.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { useLaunchEditor } from '../hooks/useLaunchEditor.js';
import type { Key } from '../hooks/useKeypress.js';

// 【補足】モック化した RadioButtonSelect に渡された props（選択肢と選択時コールバック）を保存しておく入れ物。
// テストは captured.onSelect!('keep') のように直接呼んで「選択した」状態を再現する。
interface CapturedRadio {
  items?: Array<{ value: string; label: string }>;
  onSelect?: (value: string) => void;
}
const captured: CapturedRadio = {};

// Mock RadioButtonSelect to capture its props so we can drive selections
// directly without simulating keyboard input.
//
// 日本語
// RadioButtonSelect をモックして props を捕捉し、キーボード入力を模擬せずに
// 選択操作を直接行えるようにする。
vi.mock('./shared/RadioButtonSelect.js', () => ({
  RadioButtonSelect: (props: {
    items: Array<{ value: string; label: string }>;
    onSelect: (value: string) => void;
  }) => {
    captured.items = props.items;
    captured.onSelect = props.onSelect;
    return null;
  },
}));

// Capture the keypress handler so tests can drive `o` / `t` / Esc directly.
// キー押下ハンドラーを捕捉し、テストから `o` / `t` / Esc を直接発火できるようにする。
let keyHandler: ((key: Key) => void) | undefined;
vi.mock('../hooks/useKeypress.js', () => ({
  useKeypress: (handler: (key: Key) => void) => {
    keyHandler = handler;
  },
}));

// 【補足】設定（SettingsContext）・Config・エディター起動フックをモック化し、
// 各テストの beforeEach で戻り値（setValue / setAutoSkillEnabled / launchEditor のスパイ）を設定する。
vi.mock('../contexts/SettingsContext.js', () => ({
  useSettings: vi.fn(),
}));

vi.mock('../contexts/ConfigContext.js', () => ({
  useConfig: vi.fn(),
}));

vi.mock('../hooks/useLaunchEditor.js', () => ({
  useLaunchEditor: vi.fn(),
}));

const mockedUseSettings = vi.mocked(useSettings);
const mockedUseConfig = vi.mocked(useConfig);
const mockedUseLaunchEditor = vi.mocked(useLaunchEditor);

// 【補足】モック定義の後でテスト対象を import する（vi.mock は巻き上げられるので順序は必須ではない）。
import { SkillReviewDialog } from './SkillReviewDialog.js';
import type { SkillReviewDialogProps } from './SkillReviewDialog.js';

// Track every render so afterEach can unmount it. The dialog installs a
// process.stdout resize listener via useTerminalSize on mount; without
// unmounting, repeated renders leak listeners (MaxListenersExceededWarning).
//
// 日本語
// afterEach でアンマウントできるよう、描画したものをすべて記録する。ダイアログはマウント時に
// useTerminalSize 経由で process.stdout の resize リスナーを登録するため、アンマウントしないと
// 描画を繰り返すたびにリスナーがリーク（MaxListenersExceededWarning）する。
const renderInstances: Array<ReturnType<typeof inkRender>> = [];
function render(tree: Parameters<typeof inkRender>[0]) {
  const instance = inkRender(tree);
  renderInstances.push(instance);
  return instance;
}

// 【補足】捕捉したキーハンドラーへ、名前と修飾キーを指定した Key オブジェクトを渡すヘルパー。
function pressKey(name: string, extra: Partial<Key> = {}) {
  keyHandler?.({
    name,
    ctrl: false,
    meta: false,
    shift: false,
    paste: false,
    sequence: name,
    ...extra,
  } as Key);
}

describe('SkillReviewDialog', () => {
  let tempDir: string;
  let setValue: ReturnType<typeof vi.fn>;
  let setAutoSkillEnabled: ReturnType<typeof vi.fn>;
  let launchEditor: ReturnType<typeof vi.fn>;
  let skills: Array<{
    name: string;
    description: string;
    stagedManifestPath: string;
  }>;

  // 【補足】各テストの準備:
  // 1. 捕捉用の変数をリセットする。
  // 2. OS の一時ディレクトリに 2 つのスキル（alpha / beta）の SKILL.md を実ファイルとして書く。
  //    本文の *_BODY_MARKER でプレビューに表示されたかを判定する。
  // 3. 設定・Config・エディター起動のモックを用意する（auto-skill は有効状態）。
  beforeEach(async () => {
    captured.items = undefined;
    captured.onSelect = undefined;
    keyHandler = undefined;

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-review-'));
    const alphaPath = await writeSkill(
      'auto-skill-alpha',
      '---\nname: auto-skill-alpha\ndescription: does alpha\n---\nALPHA_BODY_MARKER steps here.\n',
    );
    const betaPath = await writeSkill(
      'auto-skill-beta',
      '---\nname: auto-skill-beta\ndescription: does beta\n---\nBETA_BODY_MARKER steps here.\n',
    );
    skills = [
      {
        name: 'auto-skill-alpha',
        description: 'does alpha',
        stagedManifestPath: alphaPath,
      },
      {
        name: 'auto-skill-beta',
        description: 'does beta',
        stagedManifestPath: betaPath,
      },
    ];

    setValue = vi.fn();
    mockedUseSettings.mockReturnValue({
      setValue,
      merged: { memory: { enableAutoSkill: true } },
    } as never);
    setAutoSkillEnabled = vi.fn();
    mockedUseConfig.mockReturnValue({ setAutoSkillEnabled } as never);
    launchEditor = vi.fn().mockResolvedValue(undefined);
    mockedUseLaunchEditor.mockReturnValue(launchEditor);
  });

  // 【補足】描画をすべてアンマウントし、モックの呼び出し履歴と一時ディレクトリを片付ける。
  afterEach(async () => {
    for (const instance of renderInstances) instance.unmount();
    renderInstances.length = 0;
    vi.clearAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  /** Write a staged SKILL.md under tempDir and return its absolute path. （tempDir 配下に一時領域の SKILL.md を書き、その絶対パスを返す） */
  async function writeSkill(dirName: string, content: string): Promise<string> {
    const skillPath = path.join(tempDir, dirName, 'SKILL.md');
    await fs.mkdir(path.dirname(skillPath), { recursive: true });
    await fs.writeFile(skillPath, content);
    return skillPath;
  }

  /** Render the dialog with every callback defaulted to a fresh spy. （すべてのコールバックを新しいスパイにしてダイアログを描画する） */
  function renderDialog(
    skillsArg: SkillReviewDialogProps['skills'],
    overrides: Partial<SkillReviewDialogProps> = {},
  ) {
    return render(
      <SkillReviewDialog
        skills={skillsArg}
        onAccept={vi.fn()}
        onReject={vi.fn()}
        onClose={vi.fn()}
        onDismiss={vi.fn()}
        {...overrides}
      />,
    );
  }

  /** Write a single staged skill and render a one-skill dialog over it. （スキルを 1 件だけ書き、それを表示する 1 件用ダイアログを描画する） */
  async function renderPreviewSkill(dirName: string, content: string) {
    const stagedManifestPath = await writeSkill(dirName, content);
    return renderDialog([
      { name: dirName, description: '', stagedManifestPath },
    ]);
  }

  // 【補足】最初のスキル名・説明と「1/2」のような進捗カウンターが表示されることを検証する。
  it('renders the first pending skill name and description with a counter', () => {
    const { lastFrame } = renderDialog(skills);
    expect(lastFrame()).toContain('auto-skill-alpha');
    expect(lastFrame()).toContain('does alpha');
    expect(lastFrame()).toContain('1/2');
  });

  // Regression for #7037: the outer Box used width="100%" PLUS marginLeft={1},
  // making the dialog one column wider than the layout's dialog container
  // (DefaultAppLayout caps it at mainAreaWidth with overflow hidden), so the
  // right border was clipped off. Render inside an equivalent fixed-width,
  // overflow-hidden container and require every border row to still end with
  // its right-edge glyph.
  //
  // 日本語
  // #7037 の回帰テスト: 外側の Box が width="100%" に加えて marginLeft={1} を使っていたため、
  // ダイアログがレイアウトのダイアログ用コンテナ（DefaultAppLayout が mainAreaWidth で幅を制限し
  // overflow hidden にしている）より 1 列広くなり、右側の枠線が切れていた。
  // 同等の固定幅・overflow hidden のコンテナ内で描画し、枠線の各行が右端の記号で終わることを確認する。
  it('does not overflow a width-constrained container (right border stays visible)', () => {
    const { lastFrame } = render(
      <Box width={60} flexDirection="column" overflow="hidden">
        <SkillReviewDialog
          skills={skills}
          onAccept={vi.fn()}
          onReject={vi.fn()}
          onClose={vi.fn()}
          onDismiss={vi.fn()}
        />
      </Box>,
    );
    const lines = lastFrame()!
      .split('\n')
      .map((line) => stripAnsi(line).trimEnd())
      .filter((line) => line !== '');
    expect(lines.length).toBeGreaterThan(2);
    expect(lines[0]!.endsWith('╮')).toBe(true);
    expect(lines[lines.length - 1]!.endsWith('╯')).toBe(true);
    for (const line of lines.slice(1, -1)) {
      expect(line.endsWith('│')).toBe(true);
    }
  });

  // 【補足】複数スキルが残っている間は、個別操作に加えて一括操作と turnOff の選択肢が出ることを検証する。
  it('offers keep / discard / bulk / turn-off options while several remain', () => {
    renderDialog(skills);
    const values = (captured.items ?? []).map((i) => i.value);
    expect(values).toEqual([
      'keep',
      'discard',
      'keepAll',
      'discardAll',
      'turnOff',
    ]);
  });

  // 【補足】スキルが 1 件だけなら、一括操作は keep / discard と同じ意味になるので出さない。
  it('hides the bulk options for a single-skill batch (they would duplicate keep/discard)', () => {
    renderDialog([skills[0]!]);
    const values = (captured.items ?? []).map((i) => i.value);
    expect(values).toEqual(['keep', 'discard', 'turnOff']);
  });

  // 【補足】複数件のバッチでも、最後の 1 件になった時点で一括操作を消すことを検証する。
  it('hides the bulk options once only the last skill of a batch remains', async () => {
    renderDialog(skills);
    // Advance from skill 1/2 to the final skill 2/2, then wait for the
    // re-render to reach the mocked RadioButtonSelect.
    //
    // 日本語
    // 1/2 のスキルから最後の 2/2 へ進め、再描画がモックの RadioButtonSelect に届くまで待つ。
    captured.onSelect!('keep');
    await vi.waitFor(() => {
      const values = (captured.items ?? []).map((i) => i.value);
      expect(values).toEqual(['keep', 'discard', 'turnOff']);
    });
  });

  // 【補足】keep は現在のスキルを受け入れ（onAccept）、まだ残りがあればダイアログを閉じない。
  it('keep accepts the current skill and does NOT close while more remain', () => {
    const onAccept = vi.fn();
    const onClose = vi.fn();
    renderDialog(skills, { onAccept, onClose });
    captured.onSelect!('keep');
    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onAccept).toHaveBeenCalledWith('auto-skill-alpha');
    expect(onClose).not.toHaveBeenCalled();
  });

  // 【補足】最後のスキルを keep するとダイアログを閉じる（onClose）。
  it('keep on the last remaining skill closes the dialog', () => {
    const onAccept = vi.fn();
    const onClose = vi.fn();
    renderDialog([skills[0]!], { onAccept, onClose });
    captured.onSelect!('keep');
    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onAccept).toHaveBeenCalledWith('auto-skill-alpha');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】keepAll は残り全件を受け入れ、onClose は 1 回だけ呼ぶ。
  it('keepAll accepts every remaining skill then closes once', () => {
    const onAccept = vi.fn();
    const onClose = vi.fn();
    renderDialog(skills, { onAccept, onClose });
    captured.onSelect!('keepAll');
    expect(onAccept).toHaveBeenCalledTimes(2);
    expect(onAccept).toHaveBeenCalledWith('auto-skill-alpha');
    expect(onAccept).toHaveBeenCalledWith('auto-skill-beta');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】discardAll は残り全件を拒否（onReject）し、onClose は 1 回だけ呼ぶ。
  it('discardAll rejects every remaining skill then closes once', () => {
    const onReject = vi.fn();
    const onClose = vi.fn();
    renderDialog(skills, { onReject, onClose });
    captured.onSelect!('discardAll');
    expect(onReject).toHaveBeenCalledTimes(2);
    expect(onReject).toHaveBeenCalledWith('auto-skill-alpha');
    expect(onReject).toHaveBeenCalledWith('auto-skill-beta');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】スキルが 0 件なら何も描画せず、すぐに閉じる。
  it('renders nothing and closes when there are no skills', async () => {
    const onClose = vi.fn();
    const { lastFrame } = renderDialog([], { onClose });
    expect(lastFrame()).toBe('');
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  // ─── New: inline preview ──────────────────────────────────────────────────
  // 【補足】── 新機能: インラインプレビュー ──

  // 【補足】一時領域の SKILL.md の内容がダイアログ内に表示されることを検証する（読み込みは非同期）。
  it('renders the current staged SKILL.md content inline', async () => {
    const { lastFrame } = renderDialog(skills);
    await vi.waitFor(() => expect(lastFrame()).toContain('ALPHA_BODY_MARKER'));
  });

  // 【補足】ファイルが読めない場合に例外で落ちず「Preview unavailable」を表示することを検証する。
  it('shows a fallback when the staged file cannot be read', async () => {
    const { lastFrame } = renderDialog([
      {
        name: 'auto-skill-gone',
        description: 'missing',
        stagedManifestPath: path.join(tempDir, 'nope', 'SKILL.md'),
      },
    ]);
    await vi.waitFor(() =>
      expect(lastFrame()).toContain('Preview unavailable'),
    );
  });

  // 【補足】次のスキルへ進んだ直後、読み込みが終わるまでの間に前のスキルの本文が残って表示されない
  // （ヘッダーは B なのに本文は A、という食い違いが起きない）ことを検証する。
  it('shows loading, not the previous skill body, while the next preview loads', async () => {
    // Gate skill B's read behind a deferred promise so the window between
    // advancing and B's read resolving is reliably observable.
    //
    // 日本語
    // スキル B の読み込みを遅延 Promise（gate）で止め、「次へ進んでから B の読み込みが完了するまで」の
    // 期間を確実に観測できるようにする。
    // 【補足】fs.open をスパイし、パスに auto-skill-beta を含むときだけ gate が解決されるまで待たせる。
    // `let releaseBeta!:` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
    let releaseBeta!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseBeta = resolve;
    });
    const realOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (
      ...args: Parameters<typeof fs.open>
    ) => {
      if (String(args[0]).includes('auto-skill-beta')) await gate;
      return realOpen(...args);
    }) as unknown as typeof fs.open);

    try {
      const { lastFrame } = renderDialog(skills);
      await vi.waitFor(() =>
        expect(lastFrame()).toContain('ALPHA_BODY_MARKER'),
      );
      // Keep skill A → advance to skill B while B's read is still gated.
      // スキル A を keep → B の読み込みがまだ止められている間に B へ進む。
      captured.onSelect!('keep');
      await vi.waitFor(() => expect(lastFrame()).toContain('2/2'));
      // Skill B's header must not be rendered over skill A's stale body.
      // スキル B のヘッダーが、古いスキル A の本文の上に描画されてはならない。
      expect(lastFrame()).not.toContain('ALPHA_BODY_MARKER');
      expect(lastFrame()).toContain('Loading preview');
      releaseBeta();
      await vi.waitFor(() => expect(lastFrame()).toContain('BETA_BODY_MARKER'));
    } finally {
      openSpy.mockRestore();
    }
  });

  // 【補足】プレビュー本文に含まれる ANSI/VT 制御シーケンスが、端末に効かない文字列へ無害化されることを検証する。
  it('neutralizes ANSI/VT control sequences in the preview', async () => {
    const escPath = path.join(tempDir, 'auto-skill-esc', 'SKILL.md');
    await fs.mkdir(path.dirname(escPath), { recursive: true });
    // Body contains a raw clear-screen (ESC [ 2 J) — a model-generated file
    // could smuggle this in to wipe the terminal.
    //
    // 日本語
    // 本文に生の画面消去シーケンス（ESC [ 2 J）を含める — モデル生成のファイルなら、
    // 端末を消去するためにこれを紛れ込ませることがあり得る。
    await fs.writeFile(escPath, '---\nname: x\n---\nCTRL_\u001b[2Jclear\n');
    const { lastFrame } = renderDialog([
      { name: 'auto-skill-esc', description: '', stagedManifestPath: escPath },
    ]);
    await vi.waitFor(() => expect(lastFrame()).toContain('CTRL_'));
    // The raw clear-screen escape must not reach the terminal...
    // 生の画面消去エスケープが端末に届いてはならない…
    expect(lastFrame()).not.toContain('\u001b[2J');
    // ...it is rendered as inert, escaped text instead.
    // …代わりに無害なエスケープ済みテキストとして表示される。
    expect(lastFrame()).toContain('u001b[2J');
  });

  // 【補足】ANSI シーケンスではない単独の制御バイト（BEL など）もエスケープすることを検証する。
  it('escapes bare control bytes (e.g. BEL) that are not ANSI sequences', async () => {
    // BEL (0x07) is a bare C0 byte, not an ANSI escape sequence, so ansi-regex
    // does not catch it — the preview sanitizer must handle it separately.
    //
    // 日本語
    // BEL（0x07）は単独の C0 制御バイトで ANSI エスケープシーケンスではないため、ansi-regex では
    // 検出されない — プレビューのサニタイザーが別途処理しなければならない。
    const { lastFrame } = await renderPreviewSkill(
      'auto-skill-bel',
      `---\nname: x\n---\nBODY_${String.fromCharCode(7)}END\n`,
    );
    await vi.waitFor(() => expect(lastFrame()).toContain('BODY_'));
    // The raw BEL byte must not reach the terminal...
    // 生の BEL バイトが端末に届いてはならない…
    expect(lastFrame()).not.toContain(String.fromCharCode(7));
    // ...it is rendered as inert, escaped text instead.
    // …代わりに無害なエスケープ済みテキストとして表示される。
    expect(lastFrame()).toContain('u0007');
  });

  // 【補足】JSON.stringify ではエスケープされない DEL と C1 制御バイトも明示的にエスケープすることを検証する。
  it('escapes DEL and C1 control bytes (JSON.stringify leaves these raw)', async () => {
    // 0x9B is the 8-bit CSI (behaves like ESC[) and 0x7F is DEL. JSON.stringify
    // returns both unchanged, so they need an explicit code-point escape.
    //
    // 日本語
    // 0x9B は 8 ビット版の CSI（ESC[ と同じ働きをする）、0x7F は DEL。JSON.stringify は
    // どちらもそのまま返すので、コードポイント単位の明示的なエスケープが必要になる。
    const { lastFrame } = await renderPreviewSkill(
      'auto-skill-c1',
      `---\nname: x\n---\nC1_${String.fromCharCode(0x9b)}${String.fromCharCode(0x7f)}END\n`,
    );
    await vi.waitFor(() => expect(lastFrame()).toContain('C1_'));
    // Neither the 8-bit CSI nor DEL may reach the terminal raw...
    // 8 ビット CSI も DEL も、生のまま端末に届いてはならない…
    expect(lastFrame()).not.toContain(String.fromCharCode(0x9b));
    expect(lastFrame()).not.toContain(String.fromCharCode(0x7f));
    // ...both render as inert, escaped text.
    // …どちらも無害なエスケープ済みテキストとして表示される。
    expect(lastFrame()).toContain('u009b');
    expect(lastFrame()).toContain('u007f');
  });

  // 【補足】ヘッダーに表示するスキル名・説明もサニタイズされることを検証する。
  it('sanitizes the model-generated name and description in the header', async () => {
    // The header fields come from the same model-generated source as the
    // preview body (directory basename / frontmatter) — an escape smuggled
    // there must not bypass the sanitizer just because it is not in the body.
    //
    // 日本語
    // ヘッダーの項目はプレビュー本文と同じくモデル生成の情報源（ディレクトリ名 / frontmatter）から来る —
    // そこに紛れ込んだエスケープが「本文ではないから」という理由でサニタイザーをすり抜けてはならない。
    const stagedManifestPath = await writeSkill(
      'auto-skill-header',
      '---\nname: x\n---\nHEADER_BODY\n',
    );
    const { lastFrame } = renderDialog([
      {
        name: 'evil-\u001b[2Jname',
        description: `desc_${String.fromCharCode(7)}end`,
        stagedManifestPath,
      },
    ]);
    await vi.waitFor(() => expect(lastFrame()).toContain('HEADER_BODY'));
    // Raw escape/control bytes must not reach the terminal...
    // 生のエスケープ / 制御バイトが端末に届いてはならない…
    expect(lastFrame()).not.toContain('\u001b[2J');
    expect(lastFrame()).not.toContain(String.fromCharCode(7));
    // ...they render as inert, escaped text, same as the preview body.
    // …本文と同じく、無害なエスケープ済みテキストとして表示される。
    expect(lastFrame()).toContain('u001b[2J');
    expect(lastFrame()).toContain('u0007');
  });

  // 【補足】Windows 形式の改行（CRLF）は通常の改行として扱い、\r をエスケープ表示しないことを検証する。
  it('renders CRLF line endings as ordinary line breaks, not CR escapes', async () => {
    // Windows-authored / editor-saved file: every line ends with \r\n.
    // Windows で書かれた / エディターで保存されたファイル: 各行が \r\n で終わる。
    const { lastFrame } = await renderPreviewSkill(
      'auto-skill-crlf',
      ['---', 'name: x', '---', 'CRLF_LINE_ONE', 'CRLF_LINE_TWO', ''].join(
        '\r\n',
      ),
    );
    await vi.waitFor(() => expect(lastFrame()).toContain('CRLF_LINE_TWO'));
    // Both lines render, with no visible CR escape anywhere.
    // 両方の行が表示され、CR のエスケープ表示はどこにも出ない。
    expect(lastFrame()).toContain('CRLF_LINE_ONE');
    expect(lastFrame()).not.toContain('\\r');
  });

  // 【補足】CRLF の一部ではない単独の CR はエスケープ表示のまま残すことを検証する。
  it('still escapes a lone CR that is not part of a CRLF pair', async () => {
    // A bare CR mid-line can rewrite the current row — must stay escaped
    // (rendered as the mnemonic `\r`).
    //
    // 日本語
    // 行の途中の単独 CR は現在の行を書き換えられる（カーソルが行頭に戻る）ため、
    // エスケープしたまま（記号 `\r` として表示）にしなければならない。
    const { lastFrame } = await renderPreviewSkill(
      'auto-skill-cr',
      '---\nname: x\n---\nLONE_\rMID\n',
    );
    await vi.waitFor(() => expect(lastFrame()).toContain('LONE_'));
    expect(lastFrame()).toContain('\\r');
  });

  // 【補足】巨大なプレビューファイルを丸ごと読まず、上限付きの量（64 KiB）だけ読むことを検証する。
  // メモリ消費と描画負荷を抑えるため。
  it('reads only a bounded chunk of a huge preview file (no unbounded read)', async () => {
    // > 64 KiB so an unbounded read/render would process the whole file.
    // 64 KiB 超にする。上限なしで読み込み・描画すればファイル全体を処理してしまう大きさ。
    const body = Array.from({ length: 20000 }, (_, i) => `LINE_${i}`).join(
      '\n',
    );
    const bigPath = await writeSkill(
      'auto-skill-big',
      `---\nname: big\n---\n${body}\n`,
    );

    // Spy on the bounded read: the component must fs.open + read a capped chunk
    // rather than fs.readFile the whole file. Without the cap, fs.open is never
    // called (so openCalls stays 0 and this test fails).
    //
    // 日本語
    // 上限付き読み込みをスパイする: コンポーネントは fs.readFile でファイル全体を読むのではなく、
    // fs.open して上限サイズのチャンクを read しなければならない。上限がなければ fs.open は
    // 呼ばれない（openCalls が 0 のままでこのテストは失敗する）。
    // 【補足】open が返すファイルハンドルの read もスパイし、要求された最大読み込み長（第 3 引数 length）を記録する。
    let openCalls = 0;
    let maxReadLength = 0;
    const realOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (
      ...args: Parameters<typeof fs.open>
    ) => {
      openCalls++;
      const handle = await realOpen(...args);
      const realRead = handle.read.bind(handle);
      vi.spyOn(handle, 'read').mockImplementation(((...rargs: unknown[]) => {
        if (typeof rargs[2] === 'number') {
          maxReadLength = Math.max(maxReadLength, rargs[2]);
        }
        return (realRead as (...a: unknown[]) => unknown)(...rargs);
      }) as never);
      return handle;
    }) as unknown as typeof fs.open);

    try {
      const { lastFrame } = renderDialog([
        {
          name: 'auto-skill-big',
          description: '',
          stagedManifestPath: bigPath,
        },
      ]);
      await vi.waitFor(() => expect(lastFrame()).toContain('LINE_0'));

      // Bounded-read path was taken and never asked for more than the cap
      // (+1 byte is read only to detect truncation).
      //
      // 日本語
      // 上限付き読み込みの経路を通り、上限を超える量は要求していない
      // （+1 バイトは切り詰めが起きたかを判定するためだけに読む）。
      expect(openCalls).toBeGreaterThan(0);
      expect(maxReadLength).toBeGreaterThan(0);
      expect(maxReadLength).toBeLessThanOrEqual(64 * 1024 + 1);
      // Far-down lines are never rendered; the omission is surfaced.
      // 遠く下の行は描画されず、省略されたことが表示される。
      expect(lastFrame()).not.toContain('LINE_400');
      expect(lastFrame()).toMatch(/lines hidden/);
    } finally {
      openSpy.mockRestore();
    }
  });

  // 【補足】プレビューの高さ上限を「論理行数」ではなく「折り返し後の表示行数」で数えることを検証する。
  it('caps the preview by WRAPPED rows, not logical lines', async () => {
    // One huge logical line and one trailer. Without explicit wrap-aware
    // layout, MaxSizedBox counts 2 rows ("fits") while Ink wraps the long line
    // into dozens of rendered rows, bypassing PREVIEW_MAX_HEIGHT entirely and
    // pushing the options/footer down on small terminals.
    //
    // 日本語
    // 巨大な論理行 1 つと末尾の 1 行。折り返しを考慮したレイアウトを明示しないと、MaxSizedBox は
    // 2 行（「収まる」）と数える一方で、Ink は長い行を数十行に折り返して描画するため、
    // PREVIEW_MAX_HEIGHT を完全にすり抜け、小さい端末では選択肢やフッターが押し下げられてしまう。
    const { lastFrame } = await renderPreviewSkill(
      'auto-skill-wide',
      `---\nname: wide\n---\n${'WIDE_ROW '.repeat(300)}\nTRAILER_LINE\n`,
    );
    await vi.waitFor(() => expect(lastFrame()).toContain('WIDE_ROW'));
    const frame = lastFrame()!;
    // The wrapped rows shown never exceed the cap (one row is reserved for
    // the hidden-lines marker)...
    //
    // 日本語
    // 表示される折り返し行は上限を超えない（1 行は「行を隠した」マーカー用に確保される）…
    const wideRows = frame
      .split('\n')
      .filter((l) => l.includes('WIDE_ROW')).length;
    expect(wideRows).toBeLessThanOrEqual(11);
    // ...the overflow is surfaced, and the trailer (a hidden wrapped row) is
    // not rendered.
    //
    // 日本語
    // …はみ出しが表示され、末尾の行（隠れた折り返し行）は描画されない。
    expect(frame).toMatch(/lines hidden/);
    expect(frame).not.toContain('TRAILER_LINE');
    // The footer below the capped preview stays rendered (RadioButtonSelect
    // is mocked to null here, so assert on the real footer text instead).
    //
    // 日本語
    // 上限付きプレビューの下のフッターは表示されたまま（ここでは RadioButtonSelect が null を返す
    // モックなので、代わりに実際のフッター文言で確認する）。
    expect(frame).toContain('open in editor');
  });

  // 【補足】隠れた行がなくても、バイト数の上限で切り詰めた場合は明示的に「truncated」と表示することを検証する。
  it('flags a byte-truncated preview even when no lines are hidden', async () => {
    // A few short lines followed by a large trailing blob pushes the file past
    // the 64 KiB read cap. The trailing newlines are stripped, so the visible
    // lines fit with NO line-hidden marker — only the explicit truncation
    // marker signals that content past the cap was dropped.
    //
    // 日本語
    // 短い数行の後に大きな末尾データ（改行の連続）を置き、ファイルを 64 KiB の読み込み上限より大きくする。
    // 末尾の改行は除去されるため、見える行は「行を隠した」マーカーなしで収まる —
    // 上限を超えた内容が捨てられたことを示すのは、明示的な切り詰めマーカーだけになる。
    const content = `SHORT_1\nSHORT_2\nSHORT_3\n${'\n'.repeat(70 * 1024)}`;
    const { lastFrame } = await renderPreviewSkill(
      'auto-skill-trunc',
      `---\nname: trunc\n---\n${content}`,
    );
    await vi.waitFor(() => expect(lastFrame()).toContain('SHORT_1'));
    const frame = lastFrame()!;
    // No line-hidden marker (the short lines fit)...
    // 「行を隠した」マーカーはない（短い行は収まる）…
    expect(frame).not.toMatch(/lines hidden/);
    // ...but the byte-truncation is surfaced explicitly.
    // …しかしバイト単位の切り詰めは明示的に表示される。
    expect(frame).toMatch(/truncated/i);
  });

  // ─── New: open in editor (`o`) ────────────────────────────────────────────
  // 【補足】── 新機能: エディターで開く（`o` キー）──

  // 【補足】`o` で現在のスキルの SKILL.md パスを引数にエディターを起動することを検証する。
  it('`o` opens the current skill in the editor', async () => {
    renderDialog(skills);
    pressKey('o');
    await vi.waitFor(() => expect(launchEditor).toHaveBeenCalledTimes(1));
    expect(launchEditor).toHaveBeenCalledWith(skills[0]!.stagedManifestPath);
  });

  // 【補足】修飾キー付きの o（Ctrl+O / Cmd+O）では起動しない（他のショートカットとの衝突を避ける）。
  it('Ctrl+O and Cmd+O do not launch the editor', () => {
    renderDialog(skills);
    pressKey('o', { ctrl: true });
    pressKey('o', { meta: true });
    expect(launchEditor).not.toHaveBeenCalled();
  });

  // 【補足】Esc は「後で決める」で、onDismiss を呼ぶ（スキルは承認も拒否もされない）。
  it('Esc dismisses the dialog (decide later)', () => {
    const onDismiss = vi.fn();
    renderDialog(skills, { onDismiss });
    pressKey('escape');
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  // 【補足】エディターで保存して閉じた後、プレビューが保存後の内容に更新されることを検証する。
  it('refreshes the preview with the saved edits after the editor closes', async () => {
    const editedPath = skills[0]!.stagedManifestPath;
    // Simulate the user editing and saving the file inside the editor.
    // エディター内でユーザーがファイルを編集・保存する操作を模擬する。
    launchEditor.mockImplementationOnce(async (p: string) => {
      await fs.writeFile(
        p,
        '---\nname: auto-skill-alpha\n---\nEDITED_BODY_MARKER after save.\n',
      );
    });
    const { lastFrame } = renderDialog(skills);
    await vi.waitFor(() => expect(lastFrame()).toContain('ALPHA_BODY_MARKER'));
    pressKey('o');
    await vi.waitFor(() =>
      expect(launchEditor).toHaveBeenCalledWith(editedPath),
    );
    // Preview reloads with the saved contents...
    // プレビューは保存後の内容で再読み込みされる…
    await vi.waitFor(() => expect(lastFrame()).toContain('EDITED_BODY_MARKER'));
    // ...and the pre-edit content is gone.
    // …そして編集前の内容は消える。
    expect(lastFrame()).not.toContain('ALPHA_BODY_MARKER');
  });

  // 【補足】キー操作なしでも、ディスク上のファイル変更をファイル監視（watcher）で検知して更新することを検証する。
  it('auto-refreshes the preview when the staged file changes on disk', async () => {
    // A non-blocking GUI editor (macOS default `open -t`) resolves the launch
    // before the user saves, so the preview must pick up later saves via the
    // file watcher — no `o` keypress involved here at all.
    //
    // 日本語
    // ノンブロッキングな GUI エディター（macOS 既定の `open -t`）は、ユーザーが保存する前に起動処理が
    // 完了してしまうため、その後の保存はファイル監視で拾わなければならない — ここでは `o` キーは一切使わない。
    const { lastFrame } = renderDialog(skills);
    await vi.waitFor(() => expect(lastFrame()).toContain('ALPHA_BODY_MARKER'));
    await fs.writeFile(
      skills[0]!.stagedManifestPath,
      '---\nname: auto-skill-alpha\n---\nWATCHED_BODY_MARKER saved later.\n',
    );
    await vi.waitFor(
      () => expect(lastFrame()).toContain('WATCHED_BODY_MARKER'),
      { timeout: 5000 },
    );
    expect(lastFrame()).not.toContain('ALPHA_BODY_MARKER');
  });

  // 【補足】`o` はエディターを開くだけで、次へ進む・承認・拒否・閉じるといった副作用を起こさない。
  it('`o` does not advance, accept, reject, or close', async () => {
    const onAccept = vi.fn();
    const onReject = vi.fn();
    const onClose = vi.fn();
    const { lastFrame } = renderDialog(skills, { onAccept, onReject, onClose });
    pressKey('o');
    await vi.waitFor(() => expect(launchEditor).toHaveBeenCalled());
    expect(onAccept).not.toHaveBeenCalled();
    expect(onReject).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    // Still on the first skill.
    // まだ最初のスキルのまま。
    expect(lastFrame()).toContain('1/2');
  });

  // 【補足】エディター起動の失敗メッセージが、次のスキルへ進んだ後に残らないことを検証する。
  it('clears a stale editor error when advancing to the next skill', async () => {
    launchEditor.mockRejectedValueOnce(new Error('EDITOR_BOOM'));
    const { lastFrame } = renderDialog(skills);
    // Editor launch fails on the current skill → error is shown.
    // 現在のスキルでエディター起動が失敗 → エラーが表示される。
    pressKey('o');
    await vi.waitFor(() => expect(lastFrame()).toContain('EDITOR_BOOM'));
    // Keep advances to the next skill; the stale error must not carry over.
    // keep で次のスキルへ進む。古いエラーを引き継いではならない。
    captured.onSelect!('keep');
    await vi.waitFor(() => expect(lastFrame()).not.toContain('EDITOR_BOOM'));
  });

  // ─── New: turn off (`t`) ──────────────────────────────────────────────────
  // 【補足】── 新機能: 自動生成を止める（turnOff。以前は `t` キー）──

  // 【補足】turnOff を選ぶと、設定 memory.enableAutoSkill=false を保存し、実行中セッションでも無効化して、
  // onClose で閉じることを検証する（拒否も「後で決める」もしない）。
  it('selecting turn-off disables auto-skill and closes without rejecting or dismissing', () => {
    const onReject = vi.fn();
    const onClose = vi.fn();
    const onDismiss = vi.fn();
    renderDialog(skills, { onReject, onClose, onDismiss });
    captured.onSelect!('turnOff');
    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      'memory.enableAutoSkill',
      false,
    );
    // Also disabled for the live session, not just persisted for next launch.
    // 次回起動用に保存するだけでなく、実行中のセッションでも無効化する。
    expect(setAutoSkillEnabled).toHaveBeenCalledWith(false);
    // Closes via onClose, NOT onDismiss: dismissing would blacklist the batch
    // for the whole session, so re-enabling auto-skill from /memory could
    // never reopen it. The parent's auto-open is gated on the live flag.
    //
    // 日本語
    // onDismiss ではなく onClose で閉じる: dismiss するとそのバッチがセッション中ずっとブラックリスト入り
    // するため、/memory から auto-skill を再び有効にしても二度と開けなくなる。
    // 親側の自動表示は（設定値ではなく）実行中のフラグで制御されている。
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();
    expect(onReject).not.toHaveBeenCalled();
  });

  // 【補足】設定の保存に失敗した場合、ダイアログを開いたままにし、機能の状態も変えないことを検証する。
  it('keeps the dialog open and the feature untouched when persisting turn-off fails', async () => {
    // saveSettings re-throws write failures (read-only workspace, ENOSPC);
    // the throw must not escape the keypress handler, and a half-applied
    // turn-off (live flag off, setting still on) must not be left behind.
    //
    // 日本語
    // saveSettings は書き込み失敗（読み取り専用のワークスペース、ENOSPC = ディスク容量不足）を再 throw する。
    // その例外がキー押下ハンドラーの外へ漏れてはならず、中途半端に適用された turnOff
    // （実行中フラグはオフ、設定はオンのまま）を残してもならない。
    setValue.mockImplementation(() => {
      throw new Error('EACCES: permission denied');
    });
    const onClose = vi.fn();
    const onDismiss = vi.fn();
    const { lastFrame } = renderDialog(skills, { onClose, onDismiss });
    captured.onSelect!('turnOff');
    // The failure is surfaced in the dialog so the user can retry or move on.
    // 失敗をダイアログ内に表示し、ユーザーが再試行するか先へ進めるようにする。
    await vi.waitFor(() =>
      expect(lastFrame()).toContain('Failed to save setting'),
    );
    expect(lastFrame()).toContain('EACCES');
    expect(setAutoSkillEnabled).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  // 【補足】廃止された `t` ショートカットキーを押しても何も起きないことを検証する。
  it('the retired `t` hotkey is inert', () => {
    const onClose = vi.fn();
    const onDismiss = vi.fn();
    renderDialog(skills, { onClose, onDismiss });
    pressKey('t');
    expect(setValue).not.toHaveBeenCalled();
    expect(setAutoSkillEnabled).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  // ─── New: footer hints ────────────────────────────────────────────────────
  // 【補足】── 新機能: フッターのヒント ──

  // 【補足】フッターには「エディターで開く」と「Esc で後で決める」を表示し、turnOff は選択肢の最後に置く。
  it('footer surfaces open-in-editor and Esc; turn-off lives in the option list', () => {
    const { lastFrame } = renderDialog(skills);
    const frame = lastFrame();
    expect(frame).toContain('open in editor');
    expect(frame).toContain('Esc decide later');
    // Turn-off moved from a footer hotkey hint into a visible selector option
    // (always last). RadioButtonSelect is mocked, so assert on its items.
    //
    // 日本語
    // turnOff はフッターのショートカットキー表示から、常に表示される選択肢（常に最後）に移った。
    // RadioButtonSelect はモックなので、その items で確認する。
    expect(frame).not.toContain('turn off');
    const labels = (captured.items ?? []).map((i) => i.label);
    expect(labels[labels.length - 1]).toBe('Turn off auto-generated skills');
  });
});
