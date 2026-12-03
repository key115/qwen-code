/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: sessionTitleText.ts の単体テスト。
// セッションタイトル（会話一覧に表示される短い題名）を LLM に生成させる前に、
// ユーザー発言から「本当にユーザーが書いた依頼文」だけを抜き出す処理を検証する。
// - extractSessionTitleText(): 文字列から内部タグ（<system-reminder> 等）を除去し、
//   前後を囲む不明なラッパータグ（<context> 等）を剥がして本文を返す。
// - getSessionTitleUserText(): Message 単位で、コマンド入力・合成メッセージ・内部メッセージを除外する。
// 呼び出し元は sessionTitleService.ts / sessionTitleUtils.ts。ここが壊れると、
// システムが付けたリマインダーや添付コンテキストがタイトルに混入してしまう。
// テスト名（describe/it の文字列）は中国語で書かれているため、各テストの上に日本語で意図を添える。
import { describe, expect, it } from 'vitest';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import { INTERRUPT_MESSAGE } from '../protocol/transcript/message-utils.js';
import {
  extractSessionTitleText,
  getSessionTitleUserText,
} from './sessionTitleText.js';

// 【補足】describe 名「标题正文提取」= タイトル用本文の抽出。
describe('标题正文提取', () => {
  // 【補足】「不明なラッパー内にある %s は、ラッパー外のユーザー依頼を除外させてはいけない」。
  // <command-name> 等はコマンド入力の目印だが、<context> の中に入っているだけなら
  // メッセージ全体をコマンド扱いにせず、外側の「修复登录（ログインを修正）」を採用することを確認する。
  // it.each は配列の各要素でテストを繰り返す（JUnit の @ParameterizedTest に相当）。%s に要素が入る。
  it.each(['command-name', 'bash-input', 'local-command-stdout'])(
    '未知包装中的 %s 不能排除包装外的用户需求',
    (tag) => {
      const input = `<context><${tag}>/help</${tag}></context>\n修复登录`;
      expect(getSessionTitleUserText(createUserMessage(input))).toBe(
        '修复登录',
      );
    },
  );

  // 【補足】「同じ行で閉じる ``` は行内コードとして保持し、その後の内部ブロックは除去する」。
  // ``` を閉じない囲みコード（fence）と誤認すると、以降すべてがコード扱いになり
  // <system-reminder> が除去されなくなるため、その誤認がないことを確認する。
  // 内部ブロックは空白 1 文字に置き換わる（expected の '\n \n' 部分）。
  it('同行闭合三反引号按行内代码保留，后续内部块仍移除', () => {
    const input =
      '```<b>示例</b>```\n<system-reminder>内部提示</system-reminder>\n修复登录';
    const expected = '```<b>示例</b>```\n \n修复登录';
    expect(extractSessionTitleText(input)).toBe(expected);
    expect(getSessionTitleUserText(createUserMessage(input))).toBe(expected);
  });

  // 【補足】「4 スペースインデントのコードブロック内の %s の例はそのまま残す」。
  // Markdown ではインデント 4 つでコードブロックになるので、ユーザーがタグを例示している
  // だけのケースでは除去してはいけない。
  it.each(['system-reminder', 'context'])(
    '四空格代码块内的 %s 示例保持完整',
    (tag) => {
      const input = `分析这段代码\n\n    <${tag}>示例</${tag}>`;
      expect(extractSessionTitleText(input)).toBe(input);
      expect(getSessionTitleUserText(createUserMessage(input))).toBe(input);
    },
  );

  // 【補足】「メッセージ先頭行のインデントが抽出器に渡る前に消されてはいけない」。
  // 汎用の表示ユーティリティは各ブロックを trim() するため、先頭の 4 スペースが消えると
  // インデントコードと判定できなくなる。文字列形式・content 配列形式の両方で確認する。
  it('消息首行缩进不能在进入提取器前被抹掉', () => {
    const input = '    <context>示例</context>\n\n分析代码';
    expect(getSessionTitleUserText(createUserMessage(input))).toBe(
      input.trim(),
    );
    expect(
      getSessionTitleUserText(
        createUserMessage([{ type: 'text', text: input }]),
      ),
    ).toBe(input.trim());
  });

  // 【補足】「連続したインデントコードは保持し、通常の本文に戻った後の内部ブロックは除去する」。
  // コード領域の終わりを正しく検出できているかの確認。
  it('连续缩进代码保留，恢复普通正文后内部块仍应移除', () => {
    const code = '    <context>\n    示例\n    </context>';
    const input = `分析代码\n\n${code}\n\n<system-reminder>内部提示</system-reminder>\n修复登录`;
    const result = getSessionTitleUserText(createUserMessage(input));
    expect(result).toContain(code);
    expect(result).toContain('修复登录');
    expect(result).not.toContain('内部提示');
  });

  // 【補足】「エスケープされたバッククォート（\`）は内部ブロックをまたいでコード領域を作ってはいけない」。
  // \` と内部ブロック内の ` がペアと誤認されると、<system-reminder> がコード扱いで残ってしまう。
  it('转义反引号不能跨入内部块建立代码区域', () => {
    const input =
      '解释 \\` 字符\n<system-reminder>内部 ` 提示</system-reminder>\n修复登录';
    const expected = '解释 \\` 字符\n \n修复登录';
    expect(extractSessionTitleText(input)).toBe(expected);
    expect(getSessionTitleUserText(createUserMessage(input))).toBe(expected);
  });

  // 【補足】「偶数個のバックスラッシュはバッククォートをエスケープしない。正しいコードは保護される」。
  // '\\\\`' は実際の文字列では \\` （バックスラッシュ 2 つ = エスケープされた \ 自身）なので、
  // 後続の ` は有効な行内コードの開始。中の <system-reminder> は例示として残る。
  it('偶数个反斜杠不转义反引号，合法代码仍受保护', () => {
    const input = '\\\\`<system-reminder>示例</system-reminder>`';
    expect(extractSessionTitleText(input)).toBe(input);
  });

  // 【補足】「異常な終了タグ %s は原文のまま残す」。</x /> のような不正な形は
  // タグとして解釈せず、無理に除去しない（壊れた入力で本文を失わないため）。
  it.each(['</context />', '</system-reminder />'])(
    '异常结束标签 %s 原样保留',
    (tag) => {
      const input = `${tag}\n修复登录`;
      expect(extractSessionTitleText(input)).toBe(input);
      expect(getSessionTitleUserText(createUserMessage(input))).toBe(input);
    },
  );

  // 【補足】テーブル駆動テスト。各行は [ケース名, 入力, 期待値]。主なケース名の意味:
  // 普通正文=通常本文（前後空白は trim、改行は保持）、委派前缀=委譲元情報のプレフィックス除去、
  // 多行前缀/后缀/首尾包装/连续前缀/连续后缀=行単位で前後を囲むラッパーの除去、
  // 仅未知包装/嵌套降级/同名嵌套=本文がラッパー内にしかない場合はタグだけ外す（降格）、
  // 属性包含尖括号=属性値中の < > でタグ解析が崩れないこと、JSON 不作业务解析=JSON の中身は解釈しない、
  // 空包装/自闭合*=空・自己終了タグ、行内 HTML/行内组件/同行混排/正文中间块=本文中のタグは残す、
  // 比较符与泛型=a < b や Array<T> をタグと誤認しない、未知块未闭合/未知块交错=壊れたタグは原文維持、
  // 行内代码/围栏代码/波浪线围栏/代码里的内部标签=コード内のタグは残す、
  // 内部未闭合围栏 等=内部ブロック内の未閉じ ``` や ` が後続の解析を乱さないこと。
  it.each([
    ['普通正文', '  修复登录\n保留换行  ', '修复登录\n保留换行'],
    [
      '委派前缀',
      '<qoder_delegated_input_sources>来源</qoder_delegated_input_sources>\n\n修复登录',
      '修复登录',
    ],
    ['多行前缀', '<context>\n来源\n</context>\n修复登录', '修复登录'],
    ['后缀', '修复登录\n<context>附件</context>', '修复登录'],
    ['首尾包装', '<a>来源</a>\n修复登录\n<b>附件</b>', '修复登录'],
    ['连续前缀', '<a>来源</a>\n<b>附件</b>\n修复登录', '修复登录'],
    ['连续后缀', '修复登录\n<a>来源</a>\n<b>附件</b>', '修复登录'],
    ['仅未知包装', '<request>修复登录</request>', '修复登录'],
    ['嵌套降级', '<a><b>修复登录</b></a>', '修复登录'],
    ['同名嵌套', '<a><a>来源</a></a>\n修复登录', '修复登录'],
    [
      '属性包含尖括号',
      '<context source="a > b" other=\'c < d\'>来源</context>\n修复登录',
      '修复登录',
    ],
    [
      '带属性嵌套降级',
      '<request id="x"><part>修复登录</part></request>',
      '修复登录',
    ],
    [
      'JSON 不作业务解析',
      '<request>{"request":"修复登录"}</request>',
      '{"request":"修复登录"}',
    ],
    ['空包装', '<context></context>', ''],
    ['自闭合前缀', '<context />\n修复登录', '修复登录'],
    ['自闭合无正文', '<context />', ''],
    ['行内 HTML', '为什么 <b>加粗</b> 不生效', '为什么 <b>加粗</b> 不生效'],
    [
      '行内组件',
      '<Button>提交</Button> 为什么不响应',
      '<Button>提交</Button> 为什么不响应',
    ],
    [
      '同行混排',
      '<context>来源</context> 修复登录',
      '<context>来源</context> 修复登录',
    ],
    [
      '正文中间块',
      '第一段\n<div>示例</div>\n第二段',
      '第一段\n<div>示例</div>\n第二段',
    ],
    ['比较符与泛型', '解释 a < b 与 Array<T>', '解释 a < b 与 Array<T>'],
    ['未知块未闭合', '<context>来源\n修复登录', '<context>来源\n修复登录'],
    [
      '未知块交错',
      '<a><b>来源</a></b>\n修复登录',
      '<a><b>来源</a></b>\n修复登录',
    ],
    [
      '行内代码',
      '解释 `<context>来源</context>`',
      '解释 `<context>来源</context>`',
    ],
    [
      '围栏代码',
      '```xml\n<context>来源</context>\n```',
      '```xml\n<context>来源</context>\n```',
    ],
    [
      '波浪线围栏',
      '~~~xml\n<context>来源</context>\n~~~',
      '~~~xml\n<context>来源</context>\n~~~',
    ],
    [
      '代码里的内部标签',
      '```xml\n<system-reminder>示例</system-reminder>\n```',
      '```xml\n<system-reminder>示例</system-reminder>\n```',
    ],
    [
      '行内代码里的内部标签',
      '`<system-reminder>示例</system-reminder>`',
      '`<system-reminder>示例</system-reminder>`',
    ],
    [
      '内部未闭合围栏',
      '<loaded_context>\n```ts\n内部提示\n</loaded_context>\n修复登录',
      '修复登录',
    ],
    [
      '内部未闭合反引号不干扰后续',
      '<system-reminder>`内部提示</system-reminder>\n<context>来源</context>\n修复登录',
      '修复登录',
    ],
    [
      '内部块与后续代码隔离',
      '<loaded_context>\n```ts\n提示\n</loaded_context>\n```xml\n<div>示例</div>\n```',
      '```xml\n<div>示例</div>\n```',
    ],
  ])('%s', (_name, input, expected) => {
    expect(extractSessionTitleText(input)).toBe(expected);
  });

  // 【補足】「%s（内部タグ）は降格してタイトルに入ったり、候補になったりしてはいけない」。
  // 内部タグ（INTERNAL_TAGS）は不明ラッパーと違い、中身ごと必ず削除される。
  // 単独なら空文字 / null、ラッパー内や本文の間にあっても中身が残らないことを確認する。
  it.each([
    'system-reminder',
    'hook_context',
    'local-command-caveat',
    'loaded_context',
  ])('%s 不能降级进入标题或成为来源候选', (tag) => {
    const internal = `<${tag}>内部提示</${tag}>`;
    expect(extractSessionTitleText(internal)).toBe('');
    expect(getSessionTitleUserText(createUserMessage(internal))).toBeNull();
    expect(
      extractSessionTitleText(`<request>${internal}修复登录</request>`),
    ).toBe('修复登录');
    expect(
      extractSessionTitleText(`修复登录\n${internal}\n继续排查`).split(/\s+/),
    ).toEqual(['修复登录', '继续排查']);
  });

  // 【補足】「複数の不明ラッパーを降格したとき、中身が順序どおりに区切られて並ぶ」（くっついて 1 語にならない）。
  it('多个未知包装的降级内容按顺序分隔', () => {
    expect(
      extractSessionTitleText('<a>分析</a>\n<b>登录故障</b>').split(/\s+/),
    ).toEqual(['分析', '登录故障']);
  });

  // 【補足】「複数の text ブロックにまたがる場合は本当の本文を優先し、出典ラッパーの中身を連結しない」。
  // ブロックは '\n' で連結されてから抽出されるため、<context> は前置ラッパーとして剥がされる。
  // 画像ブロックは text ではないので無視される。
  it('跨 text block 优先取真实正文，不拼接来源降级内容', () => {
    const message = createUserMessage([
      { type: 'text', text: '<context>来源</context>' },
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'test' },
      },
      { type: 'text', text: '修复登录' },
    ]);
    expect(getSessionTitleUserText(message)).toBe('修复登录');
  });

  // 【補足】「内部メッセージのフラグ（isMeta / 圧縮要約 / トランスクリプト表示専用 / system 由来）は、
  // ラッパー降格によって通過させてはいけない」。これらはユーザーの依頼ではないので必ず null。
  // `as const` はリテラル型 'system' として扱わせる指定（string に広がらないようにする）。
  it.each([
    { isMeta: true },
    { isCompactSummary: true },
    { isVisibleInTranscriptOnly: true },
    { origin: { kind: 'system' as const } },
  ])('内部消息标志不因包装降级被放行：%j', (options) => {
    expect(
      getSessionTitleUserText(
        createUserMessage('<request>修复登录</request>', options),
      ),
    ).toBeNull();
  });

  // 【補足】「origin 未指定、または human 由来なら抽出できる」。上のテストの正常系側。
  it.each([undefined, { kind: 'human' as const }])(
    '缺省或 human origin 可提取：%j',
    (origin) => {
      expect(
        getSessionTitleUserText(createUserMessage('修复登录', { origin })),
      ).toBe('修复登录');
    },
  );

  // 【補足】「コマンドと合成メッセージはユーザー依頼として扱わない」。
  // スラッシュコマンド（/resume）、? ヘルプ、中断メッセージ、シェル実行の入出力タグなどは
  // タイトルの元にならないこと。最後の例は内部ブロック除去後に /rename だけが残るケース。
  it.each([
    '/resume',
    '?help',
    INTERRUPT_MESSAGE,
    '<command-name>/help</command-name>',
    '<bash-input>pwd</bash-input>',
    '<local-command-stdout>输出</local-command-stdout>',
    '<bash-stdout>输出</bash-stdout><bash-stderr></bash-stderr>',
    '<loaded_context>上下文</loaded_context>\n/rename',
  ])('命令与合成消息不作为用户需求：%s', (text) => {
    expect(getSessionTitleUserText(createUserMessage(text))).toBeNull();
  });

  // 【補足】「ツール実行結果（tool_result）はタイトル本文にしない」。
  // tool_result はユーザーロールで送られるがユーザーの発言ではないため。
  it('工具结果不作为标题正文', () => {
    expect(
      getSessionTitleUserText(
        createUserMessage([
          { type: 'tool_result', tool_use_id: 'tool', content: '修复登录' },
        ]),
      ),
    ).toBeNull();
  });
});
