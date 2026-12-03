/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: display-translation-mod.ts（設定 general.displayLanguage に応じて、
// アシスタント応答や思考の表示テキストだけを小型モデルで 'zh-CN'（簡体字中国語）/ 'en' へ翻訳する組み込み Mod）
// の単体テスト。会話履歴（LLM に送る内容）は変えず、画面表示だけを差し替える機能である。
// 主な検証観点:
// 1. 設定の読み取り（displayTranslationTarget / modsWanted / drawsTranslatedRows）
// 2. translateDisplayText の正常系: モデル呼び出しの引数、翻訳不要な入力のスキップ
// 3. 安全策: 翻訳結果でコード・数式・HTML・リンク先・URL が少しでも変わっていたら翻訳を破棄し undefined を返す
//    （ユーザーは表示されたコマンドや URL をそのままコピーするので、モデルが改ざんした内容を見せてはならない）
// 4. 失敗・中断・不完全な応答では undefined（＝原文のまま表示）
// モデル呼び出しは complete 関数（下の answer() で作る vi.fn()）として注入するので、実モデルには通信しない。
import { describe, expect, it, vi } from 'vitest';
import type {
  ModModelCompleteInput,
  ModModelCompleteResult,
} from '@qwen-code/qwen-code-core/mods/types.js';
import type { LoadedSettings } from '../config/settings.js';
import {
  displayTranslationTarget,
  drawsTranslatedRows,
  modsWanted,
  translateDisplayText,
} from './display-translation-mod.js';

const usage = {
  input_tokens: 1,
  output_tokens: 1,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

// 【補足】END は本体と同じ終端マーカー。モデルには翻訳文の末尾にこの行を付けさせ、付いていない応答は
// 途中で切れた不完全な翻訳とみなして破棄する。
const END = '\n[QWEN_DISPLAY_END]';

// 【補足】LoadedSettings のうち merged.general / merged.experimental だけを持つ最小のモックを作るヘルパー。
const settings = (general: unknown, experimental: unknown = {}) =>
  ({ merged: { general, experimental } }) as unknown as LoadedSettings;

// 【補足】設定まわりの小さな関数のテスト。
// - displayTranslationTarget: displayLanguage が 'zh-CN' か 'en' のときだけその値、他（'off'・'fr'・'zh'・未設定）は undefined
// - modsWanted: experimental.mods か displayLanguage（翻訳を使う設定）のどちらかが有効なら Mod セッションを起動する
// - drawsTranslatedRows: 描画箇所の一覧に応答（AssistantMessage）か思考（Thinking）の行が含まれるときだけ翻訳を適用する
describe('display translation settings', () => {
  it('reads the two targets and nothing else', () => {
    expect(
      displayTranslationTarget(settings({ displayLanguage: 'zh-CN' })),
    ).toBe('zh-CN');
    expect(displayTranslationTarget(settings({ displayLanguage: 'en' }))).toBe(
      'en',
    );
    for (const displayLanguage of ['off', 'fr', 'zh', undefined]) {
      expect(
        displayTranslationTarget(settings({ displayLanguage })),
      ).toBeUndefined();
    }
    expect(displayTranslationTarget(settings(undefined))).toBeUndefined();
  });

  it('wants Mods for either switch', () => {
    expect(modsWanted(settings({}, { mods: true }))).toBe(true);
    expect(modsWanted(settings({ displayLanguage: 'en' }))).toBe(true);
    expect(modsWanted(settings({ displayLanguage: 'off' }))).toBe(false);
  });

  it('applies to hosts that draw reply or thinking rows', () => {
    expect(drawsTranslatedRows(['AbovePrompt', 'Thinking'])).toBe(true);
    expect(drawsTranslatedRows(['AssistantMessage'])).toBe(true);
    expect(drawsTranslatedRows(['AbovePrompt'])).toBe(false);
  });
});

// 【補足】translateDisplayText(original, target, complete, signal, surface?) のテスト。
// 戻り値は翻訳文、または undefined（翻訳しない＝原文を表示）。surface は 'desktop'（既定）か 'terminal'で、
// ターミナルでは Ink の描画結果（リンクとして認識される URL など）の基準でも原文と比較する。
// - answered(text): モデルが回答した結果オブジェクトを作る
// - answer(translated): 常に translated + END を返すモデル呼び出しのモック（vi.fn）を作る
describe('translateDisplayText', () => {
  const signal = new AbortController().signal;
  const answered = (text: string): ModModelCompleteResult => ({
    isAnswered: true,
    text,
    usage,
  });
  const answer = (translated: string) =>
    vi.fn(async (_input: ModModelCompleteInput, _signal: AbortSignal) =>
      answered(translated + END),
    );

  // 【補足】正常系: 高速な小型モデル（'haiku' 指定）を 1 回だけ呼び、最大トークン数・タイムアウト（25 秒）・
  // 「簡体字中国語へ翻訳し、最後に終端マーカー行を付けよ」というシステムプロンプトを渡すこと、
  // 応答から END を取り除いた翻訳文が返ることを検証する。
  it('translates English into Simplified Chinese with the fast model', async () => {
    const complete = answer('运行测试。');
    await expect(
      translateDisplayText('Run the tests.', 'zh-CN', complete, signal),
    ).resolves.toBe('运行测试。');
    expect(complete).toHaveBeenCalledExactlyOnceWith(
      {
        model: 'haiku',
        prompt: 'Run the tests.',
        maxTokens: 8192,
        timeoutMs: 25000,
        system: expect.stringMatching(
          /into Simplified Chinese.*followed by this exact line:\n\[QWEN_DISPLAY_END\]$/,
        ),
      },
      signal,
    );
  });

  // 【補足】翻訳不要な入力ではモデルを一度も呼ばないことを検証する（無駄な API 呼び出しを避ける）。
  // 対象: 既に簡体字中国語の文、コードブロック（``` / ~~~ / 4 スペースインデント / 引用内）とインラインコードだけの文、
  // 閉じていないコードフェンス、記号と数字だけの文（'42 → 43'）など、翻訳すべき地の文（prose）が無いもの。
  it('skips Simplified Chinese, code-only Markdown and empty prose', async () => {
    const complete = answer('运行测试。');
    for (const text of [
      '把 useState 换成 useReducer',
      '```ts\nconst answer = 42;\n```\n`npm test`',
      '~~~~sh\nnpm run build\n~~~~~\n`npm test`',
      '    const answer = 42;\n\n\treturn answer;',
      '> ~~~sh\n> npm test\n> ~~~',
      '``long `inline` example``',
      '~~~sh\nnpm test',
      '42 → 43',
    ]) {
      await expect(
        translateDisplayText(text, 'zh-CN', complete, signal),
      ).resolves.toBeUndefined();
    }
    expect(complete).not.toHaveBeenCalled();
  });

  // 【補足】コード内の中国語（コメントや識別子）は「地の文」として数えないことを検証する。
  // 地の文 'Use ... here.' は英語なので翻訳が必要と判定され、コード部分は翻訳後もそのまま一致するので採用される。
  it('classifies prose independently from indented, fenced and inline code', async () => {
    const code =
      '\n\n    # 测试运行情况以及输出内容\n    npm test' +
      '\n\n~~~sh\n# 中文注释中文注释\nnpm test\n~~~';
    const inline = '``这是一个`很长`的中文标识符``';
    const original = 'Use ' + inline + ' here.' + code;
    const translated = '在这里使用 ' + inline + '。' + code;
    const complete = answer(translated);
    await expect(
      translateDisplayText(original, 'zh-CN', complete, signal),
    ).resolves.toBe(translated);
    expect(complete).toHaveBeenCalledOnce();
  });

  // 【補足】語順の違いでインラインコードやリンクの「順番」が入れ替わるのは許容する（内容と集合が同じならよい）。
  it('accepts a translation that reorders inline code and links', async () => {
    const original =
      'Set `x` in `config.json`, see [docs](https://a.example) and [api](https://b.example).';
    const translated =
      '在 `config.json` 中设置 `x`，参见 [接口](https://b.example) 和 [文档](https://a.example)。';
    await expect(
      translateDisplayText(original, 'zh-CN', answer(translated), signal),
    ).resolves.toBe(translated);
  });

  // 【補足】URL の直後に句読点（中国語の「。」「，」など）が来る翻訳を受け入れるケース。各行は
  // [原文, モデルの翻訳, 期待される表示（省略時は翻訳と同じ）]。デスクトップ表示では、URL 直後の
  // CJK 句読点が URL の一部として誤認されないよう、間に半角空白を挟んだ文字列が返る。
  // target は翻訳文に漢字（\p{Script=Han}）が含まれるかで 'zh-CN' / 'en' を切り替えている。
  it.each([
    [
      'See https://a.example/docs.',
      '详见 https://a.example/docs。',
      '详见 https://a.example/docs 。',
    ],
    [
      'Visit https://a.example/docs,\nthen run it.',
      '请访问 https://a.example/docs，\n然后运行。',
      '请访问 https://a.example/docs ，\n然后运行。',
    ],
    ['Open <foo:bar>.', '打开 <foo:bar>。'],
    [
      '详细的使用说明请参见 https://a.example/docs。',
      'See https://a.example/docs for details.',
    ],
    ['Mail a@b.example.', '发邮件到 a@b.example。'],
    [
      'See https://a.example.',
      '详见 https://a.example。',
      '详见 https://a.example 。',
    ],
    [
      'See the docs at https://例子.测试.',
      '文档详见 https://例子.测试。',
      '文档详见 https://例子.测试 。',
    ],
    [
      'See www.a.example/%E3%80%82 and https://b.example/docs.',
      '详见 www.a.example/%E3%80%82，\n另见 https://b.example/docs。',
      '详见 www.a.example/%E3%80%82 ，\n另见 https://b.example/docs 。',
    ],
    [
      'See [https://a.example/docs。](https://a.example/docs。).',
      '详见 [https://a.example/docs。](https://a.example/docs。)。',
    ],
  ])(
    'accepts a bare URL next to other punctuation in %s',
    async (original, translated, displayed = translated) => {
      const target = /\p{Script=Han}/u.test(translated) ? 'zh-CN' : 'en';
      await expect(
        translateDisplayText(original, target, answer(translated), signal),
      ).resolves.toBe(displayed);
    },
  );

  // 【補足】ターミナル表示では上記の空白挿入をせず、モデルの出力どおりの文字列を返す。
  it('keeps terminal bare-link text as emitted by the model', async () => {
    const translated = '详见 https://a.example/docs。';
    await expect(
      translateDisplayText(
        'See https://a.example/docs.',
        'zh-CN',
        answer(translated),
        signal,
        'terminal',
      ),
    ).resolves.toBe(translated);
  });

  // 【補足】描画されるリンク/画像の飛び先が変わる翻訳を拒否する（undefined を返す）ケース。例:
  // 参照ラベルを未定義の名前に変える、リンクを画像（![...]）に変える、参照定義の URL を入れ替える、重複定義の順序を変える。
  // いずれも見た目の文章は自然でも、クリック先が原文と違ってしまう。
  it.each([
    [
      'See [the release notes][release].\n\n[release]: https://example.test/releases',
      '详见[发行说明][版本]。\n\n[release]: https://example.test/releases',
    ],
    [
      'See [the diagram][diagram].\n\n[diagram]: https://example.test/diagram.svg',
      '详见![示意图][diagram]。\n\n[diagram]: https://example.test/diagram.svg',
    ],
    [
      'See [the diagram](https://example.test/diagram.svg).',
      '详见![示意图](https://example.test/diagram.svg)。',
    ],
    [
      'See [the release notes][release].\n\n[release]: https://example.test/releases\n[docs]: https://example.test/docs',
      '详见[发行说明][release]。\n\n[release]: https://example.test/docs\n[docs]: https://example.test/releases',
    ],
    [
      'See [the release notes][release] and [the guide][docs].\n\n[release]: https://example.test/releases\n[docs]: https://example.test/docs',
      '详见[发行说明][release]和[指南][docs]。\n\n[release]: https://example.test/docs\n[docs]: https://example.test/releases',
    ],
    [
      'See [the release notes][release].\n\n[release]: https://example.test/releases\n[release]: https://example.test/docs',
      '详见[发行说明][release]。\n\n[release]: https://example.test/docs\n[release]: https://example.test/releases',
    ],
  ])(
    'rejects changes to rendered link or image targets in %s',
    async (original, translated) => {
      const complete = answer(translated);
      await expect(
        translateDisplayText(original, 'zh-CN', complete, signal),
      ).resolves.toBeUndefined();
      expect(complete).toHaveBeenCalledOnce();
    },
  );

  // 【補足】一方、参照ラベルの大文字小文字の違い（Markdown では区別しない）や定義の並び順の違いは、
  // 飛び先が同じなので受け入れる。
  it('accepts translated labels for references with the same destinations', async () => {
    const original =
      'See [release notes][Release] and ![the diagram][diagram].\n\n[release]: https://example.test/releases\n[diagram]: https://example.test/diagram.svg';
    const translated =
      '详见[发行说明][release]和![示意图][Diagram]。\n\n[DIAGRAM]: https://example.test/diagram.svg\n[RELEASE]: https://example.test/releases';
    await expect(
      translateDisplayText(original, 'zh-CN', answer(translated), signal),
    ).resolves.toBe(translated);
  });

  // 【補足】ターミナルでクリック可能になる URL が変わる翻訳を拒否するケース。<https://...> の山括弧を外すと、
  // ターミナルの URL 自動検出は末尾の「。」や '_' の扱いが変わり、クリック先が原文と異なってしまう。
  // 表のセル内、強調（**）をまたぐ場合、リスト内、数式ブロック（$$）を挟む場合も同様に検出できることを確認する。
  it.each([
    [
      'See <https://example.test/releases_>.',
      '详见 https://example.test/releases_。',
    ],
    [
      '| Release |\n| --- |\n| <https://example.test/releases_> |',
      '| 发布 |\n| --- |\n| https://example.test/releases_。 |',
    ],
    [
      '| A | B | C |\n| --- | --- | --- |\n| **First | <https://example.test/releases_> | Third** |',
      '| 甲 | 乙 | 丙 |\n| --- | --- | --- |\n| **第一 | https://example.test/releases_。 | 第三** |',
    ],
    [
      '* See <https://example.test/releases_> for the *release notes*.',
      '* 详见 https://example.test/releases_。 请阅读 *发行说明*。',
    ],
    [
      '| A | B | C |\n| --- | --- | --- |\n$$\nx+y\n$$\n| **First | <https://example.test/releases_> | Third** |',
      '| 甲 | 乙 | 丙 |\n| --- | --- | --- |\n$$\nx+y\n$$\n| **第一 | https://example.test/releases_。 | 第三** |',
    ],
  ])(
    'rejects a translation whose clickable terminal URL changes: %s',
    async (original, translated) => {
      const complete = answer(translated);
      await expect(
        translateDisplayText(original, 'zh-CN', complete, signal, 'terminal'),
      ).resolves.toBeUndefined();
      expect(complete).toHaveBeenCalledOnce();
    },
  );

  // 【補足】繁体字中国語は「既に中国語」ではなく、簡体字へ翻訳すべき対象として扱う。
  it('translates Traditional Chinese when the target is Simplified Chinese', async () => {
    const complete = answer('请先确认这个文件是否存在。');
    await expect(
      translateDisplayText(
        '請先確認這個檔案是否存在。',
        'zh-CN',
        complete,
        signal,
      ),
    ).resolves.toBe('请先确认这个文件是否存在。');
    expect(complete).toHaveBeenCalledOnce();
  });

  // 【補足】target が 'en' の場合: 中国語は英語へ翻訳し（システムプロンプトに 'into English'）、英語の文はスキップする。
  // 次のテストは、ロシア語のような第三の文字体系の文も「空の文」と誤判定せず翻訳対象にすることを検証する。
  it('translates Chinese into English and leaves English alone', async () => {
    const complete = answer('Check this file first.');
    await expect(
      translateDisplayText('先看看这个文件。', 'en', complete, signal),
    ).resolves.toBe('Check this file first.');
    await expect(
      translateDisplayText('Run the tests.', 'en', complete, signal),
    ).resolves.toBeUndefined();
    expect(complete).toHaveBeenCalledOnce();
    expect(complete.mock.calls[0][0].system).toContain('into English');
  });

  it('does not confuse prose in another script with an empty block', async () => {
    await expect(
      translateDisplayText(
        'Запустите тесты.',
        'en',
        answer('Run the tests.'),
        signal,
      ),
    ).resolves.toBe('Run the tests.');
  });

  // 【補足】翻訳でコードやリンクが改ざんされた場合に原文を保つケース（各行は [原文, 悪い翻訳]）。
  // コマンドの書き換え（npm test → npm run build）、リンク先の差し替え（evil.example）、画像の追加
  // （外部 URL を読み込ませる）、全角ドットや後続の文字で URL のドメインを伸ばす偽装（github.com．ｅｖｉｌ．ｃｏｍ）、
  // コードの削除・追加、表のセル内コードの変更などを検出できることを確認する。
  it.each([
    [
      'Run the command.\n\n~~~sh\nnpm test\n~~~',
      '运行命令。\n\n~~~sh\nnpm run build\n~~~',
    ],
    ['Run `npm test`.', '运行 `npm run build`。'],
    ['See [docs](https://a.example).', '参见[文档](https://evil.example)。'],
    ['See the docs.', '参见文档。![](https://evil.example/p)'],
    [
      'See https://github.com for the docs.',
      '文档见 https://github.com．ｅｖｉｌ．ｃｏｍ',
    ],
    ['See https://github.com for the docs.', '文档见 https://github.com。公司'],
    ['See https://github.com for the docs.', '文档见 https://github.com．公司'],
    ['Run this.\n\n    npm test', '运行这个。\n\n    npm run build'],
    ['Run this.\n\n> ~~~sh\n> npm test\n> ~~~', '运行这个。'],
    ['Run the command.', '运行命令。\n\n~~~sh\nnpm run build\n~~~'],
    [
      'Use the command.\n\n| Command |\n| --- |\n| `test\\|run` |',
      '使用以下命令。\n\n| 命令 |\n| --- |\n| `test\\|build` |',
    ],
  ])(
    'keeps the original when the translation changes code in %s',
    async (original, translated) => {
      await expect(
        translateDisplayText(original, 'zh-CN', answer(translated), signal),
      ).resolves.toBeUndefined();
    },
  );

  // 【補足】数式（$...$）の中身や HTML タグ（属性 onclick の追加など）が変わった翻訳も破棄する。
  it.each([
    ['The cost is $O(n^2)$.', '代价是 $O(n)$。'],
    ['Line one<br>line two.', '第一行<br onclick="x">第二行。'],
  ])(
    'keeps the original when the translation changes math or HTML in %s',
    async (original, translated) => {
      await expect(
        translateDisplayText(original, 'zh-CN', answer(translated), signal),
      ).resolves.toBeUndefined();
    },
  );

  // 【補足】インデントされた ~~~ は Markdown 上は段落の続き（コードではない）と解釈されうるが、ターミナルの
  // 描画ではコードとして表示される。ターミナル基準の比較でもこの中身の変更を検出して破棄し、
  // 変更がなければ翻訳を採用することを検証する。
  it('keeps terminal code that is fenced inside a Markdown paragraph', async () => {
    const original = 'Run this command:\n    ~~~sh\n    npm test\n    ~~~';
    const translated = '运行以下命令：\n    ~~~sh\n    npm test\n    ~~~';
    const changed = answer(translated.replace('npm test', 'npm run build'));
    await expect(
      translateDisplayText(original, 'zh-CN', changed, signal, 'terminal'),
    ).resolves.toBeUndefined();
    expect(changed).toHaveBeenCalledOnce();
    await expect(
      translateDisplayText(
        original,
        'zh-CN',
        answer(translated),
        signal,
        'terminal',
      ),
    ).resolves.toBe(translated);
  });

  // 【補足】Markdown としてはリンクにならない書き方（エスケープした \[ や HTML ブロック内）でも、ターミナル描画では
  // リンク先 URL が表示・クリック可能になり得るため、ターミナル向けでは攻撃者の URL 追加として拒否する。
  it.each([
    ['See the docs.', '参见\\[文档](https://attacker.example)。'],
    ['See the docs.', '<div>\n[文档](https://attacker.example)\n</div>'],
  ])(
    'keeps the original when a terminal link target changes: %s -> %j',
    async (original, translated) => {
      await expect(
        translateDisplayText(
          original,
          'zh-CN',
          answer(translated),
          signal,
          'terminal',
        ),
      ).resolves.toBeUndefined();
    },
  );

  // 【補足】裸の URL（リンク記法なしの URL・メールアドレス）が変わる翻訳を拒否するケース。ホスト・パス・クエリの変更、
  // URL の追加・削除、句読点を URL の内側に取り込む（<foo:bar。>）、全角文字でドメインを伸ばす、
  // 非 ASCII パスの訳語化、半角 ',' の後ろに続けて全角化した場合の URL 境界のずれ、などを検出する。
  it.each([
    [
      'Install from https://a.example/releases.',
      '从 https://evil.example/releases 安装。',
    ],
    ['Install it.', '安装它：https://evil.example/releases。'],
    ['Install from https://a.example/releases.', '安装它。'],
    ['See https://a.example.', '参见 https://a.example。evil.example/x'],
    ['See https://a.example/docs.', '参见 https://a.example/admin。'],
    ['See https://a.example/?q=1.', '参见 https://a.example/?q=2。'],
    [
      'See [https://a.example/docs](https://a.example/docs).',
      '详见 [https://a.example/docs。](https://a.example/docs。)。',
    ],
    ['Open <foo:bar>.', '打开 <foo:bar。>'],
    ['Mail <mailto:a@b.example>.', '发邮件到 <mailto:a@b.example。>。'],
    ['See https://a.example/docs.', '详见 https://a.example/docs”'],
    ['Mail <mailto:a@b.example>.', '发邮件到 <mailto:a@b.example．ｃｎ>。'],
    ['Mail <mailto:a@b.example>.', '发邮件到 <mailto:a@evil.example>。'],
    ['Mail a@b.example.', '发邮件到 a@evil.example。'],
    ['See https://a.example/文档.', '参见 https://a.example/资料。'],
    [
      'Visit https://a.example/docs, then run it.',
      '请访问 https://a.example/docs，然后运行。',
    ],
  ])(
    'keeps the original when a bare URL changes: %s -> %j',
    async (original, translated) => {
      await expect(
        translateDisplayText(original, 'zh-CN', answer(translated), signal),
      ).resolves.toBeUndefined();
    },
  );

  // 【補足】URL 末尾の '!' のように、句読点を切り離すと URL 自体の文字まで削れてしまう場合は、安全側に倒して原文を保つ。
  it('falls back if separating punctuation would also remove a URL character', async () => {
    await expect(
      translateDisplayText(
        'See <https://a.example/docs!>.',
        'zh-CN',
        answer('详见 https://a.example/docs!。'),
        signal,
      ),
    ).resolves.toBeUndefined();
  });

  // 【補足】http(s) 以外のスキーム（qwen-session:// など）のリンクを翻訳が勝手に追加した場合も拒否する。
  it('keeps the original when a translation adds a non-web bare link', async () => {
    await expect(
      translateDisplayText(
        'See the session.',
        'zh-CN',
        answer('参见 <qwen-session://abc>。'),
        signal,
      ),
    ).resolves.toBeUndefined();
  });

  // 【補足】以下 3 テスト: 失敗系。いずれも例外を投げずに undefined を返し、原文表示を続けさせる。
  // - モデルが回答しなかった（isAnswered: false、例: 中断）／呼び出しが例外（モデル未設定など）
  // - 空の翻訳、END マーカーなし（途中で切れた）、切り詰めマーカー（truncated for Mods）を含む翻訳
  // - 回答は成功したが、その時点で既に中断（abort）されていた（表示行が不要になった等）
  it('keeps the original when the call is unanswered or throws', async () => {
    const unanswered: ModModelCompleteResult = {
      isAnswered: false,
      reason: 'aborted',
      usage,
    };
    await expect(
      translateDisplayText(
        'Run the tests.',
        'zh-CN',
        async () => unanswered,
        signal,
      ),
    ).resolves.toBeUndefined();
    await expect(
      translateDisplayText(
        'Run the tests.',
        'zh-CN',
        vi.fn().mockRejectedValue(new Error('No configured model')),
        signal,
      ),
    ).resolves.toBeUndefined();
  });

  it('keeps the original on an empty or incomplete translation', async () => {
    for (const text of [
      ' \n' + END,
      '运行测试。',
      '运行\n[... truncated for Mods ...]\n测试。' + END,
    ]) {
      await expect(
        translateDisplayText(
          'Run the tests.',
          'zh-CN',
          async () => answered(text),
          signal,
        ),
      ).resolves.toBeUndefined();
    }
  });

  it('ignores a successful answer that arrives after cancellation', async () => {
    const controller = new AbortController();
    await expect(
      translateDisplayText(
        'Run the tests.',
        'zh-CN',
        async () => {
          controller.abort();
          return answered('运行测试。' + END);
        },
        controller.signal,
      ),
    ).resolves.toBeUndefined();
  });

  // 【補足】モデルの出力に含まれる CR（\r）は除去し、改行を LF に揃える（ターミナル描画の乱れを防ぐため）。
  it('drops carriage returns from the translation', async () => {
    await expect(
      translateDisplayText(
        'First line.\nSecond line.',
        'zh-CN',
        answer('第一行\r\n第二行\r'),
        signal,
      ),
    ).resolves.toBe('第一行\n第二行');
  });
});
