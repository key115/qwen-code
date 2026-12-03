/**
 * @license
 * Copyright 2025 Qwen team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/i18n/languageUtils.ts のテスト。
// languageUtils は「LLM の応答言語」を扱う。UI の表示言語（i18n）とは別に、モデルにどの言語で答えさせるかを
// output-language.md（~/.qwen/ 配下などのルールファイル）に書き出し、そのファイルがシステムプロンプトの
// コンテキストとして読み込まれる。起動時は packages/cli/src/llm.tsx の initializeLlmOutputLanguage()、
// 設定画面からは ui/components/SettingsDialog.tsx の writeOutputLanguageAndRegisterPath() が呼ぶ。
// テストでは node:fs をすべてモックにし、実ファイルを書かずに「何を・どこへ書いたか」を検証する。
// 'auto' は「ユーザーの入力と同じ言語で答える」ルールを意味する。

import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

// Mock fs module
//
// 日本語
// fs モジュールをモックに置き換える。
vi.mock('node:fs', () => ({
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  readFileSync: vi.fn(),
}));

// Mock i18n module
//
// 日本語
// i18n モジュールをモックに置き換える。
vi.mock('./index.js', () => ({
  detectSystemLanguage: vi.fn(),
  getLanguageNameFromLocale: vi.fn((locale: string) => {
    const map: Record<string, string> = {
      en: 'English',
      'zh-tw': 'Traditional Chinese',
      zh: 'Chinese',
      ru: 'Russian',
      de: 'German',
      ja: 'Japanese',
      ko: 'Korean',
      fr: 'French',
      es: 'Spanish',
    };
    return map[locale.toLowerCase()] || 'English';
  }),
}));

// Mock @qwen-code/qwen-code-core
//
// 日本語
// @qwen-code/qwen-code-core をモックに置き換える。
vi.mock('@qwen-code/qwen-code-core', () => ({
  Storage: {
    getGlobalQwenDir: vi.fn(() => '/mock/home/.qwen'),
  },
}));

import * as i18n from './index.js';
import {
  OUTPUT_LANGUAGE_AUTO,
  isAutoLanguage,
  normalizeOutputLanguage,
  resolveOutputLanguage,
  resolveOutputLanguageOrPreserveAuto,
  writeOutputLanguageFile,
  updateOutputLanguageFile,
  writeOutputLanguageAndRegisterPath,
  initializeLlmOutputLanguage,
} from './languageUtils.js';

// 【補足】vi.mock は巻き上げられてファイル先頭で実行されるため、上の import * as i18n / fs は
// すでにモック版になっている。vi.mocked(fs.existsSync) で型付きのモック関数として扱える。
describe('languageUtils', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】「自動（ユーザーの言語に合わせる）」を表す定数値の確認。
  describe('OUTPUT_LANGUAGE_AUTO', () => {
    it('should be "auto"', () => {
      expect(OUTPUT_LANGUAGE_AUTO).toBe('auto');
    });
  });

  // 【補足】'auto'（大文字小文字を問わない）・undefined・null・空文字を「自動」とみなし、具体的な言語名やロケールコードは自動とみなさないこと。
  describe('isAutoLanguage', () => {
    it('should return true for "auto"', () => {
      expect(isAutoLanguage('auto')).toBe(true);
    });

    it('should return true for "AUTO" (case insensitive)', () => {
      expect(isAutoLanguage('AUTO')).toBe(true);
    });

    it('should return true for "Auto" (case insensitive)', () => {
      expect(isAutoLanguage('Auto')).toBe(true);
    });

    it('should return true for undefined', () => {
      expect(isAutoLanguage(undefined)).toBe(true);
    });

    it('should return true for null', () => {
      expect(isAutoLanguage(null)).toBe(true);
    });

    it('should return true for empty string', () => {
      expect(isAutoLanguage('')).toBe(true);
    });

    it('should return false for explicit language', () => {
      expect(isAutoLanguage('Chinese')).toBe(false);
    });

    it('should return false for locale code', () => {
      expect(isAutoLanguage('zh')).toBe(false);
    });
  });

  // 【補足】ロケールコード（en, zh, zh-TW など）を LLM に伝える英語の言語名（English, Chinese など）に
  // 変換すること。大文字小文字を区別せず、言語名や未知の値はそのまま残す。
  describe('normalizeOutputLanguage', () => {
    it('should convert "en" to "English"', () => {
      expect(normalizeOutputLanguage('en')).toBe('English');
    });

    it('should normalize "english" to "English"', () => {
      expect(normalizeOutputLanguage('english')).toBe('English');
      expect(normalizeOutputLanguage('English')).toBe('English');
      expect(normalizeOutputLanguage('en-US')).toBe('English');
    });

    it('should convert "zh" to "Chinese"', () => {
      expect(normalizeOutputLanguage('zh')).toBe('Chinese');
    });

    it('should convert "ru" to "Russian"', () => {
      expect(normalizeOutputLanguage('ru')).toBe('Russian');
    });

    it('should convert "de" to "German"', () => {
      expect(normalizeOutputLanguage('de')).toBe('German');
    });

    it('should convert "ja" to "Japanese"', () => {
      expect(normalizeOutputLanguage('ja')).toBe('Japanese');
    });

    it('should be case insensitive for locale codes', () => {
      expect(normalizeOutputLanguage('ZH')).toBe('Chinese');
      expect(normalizeOutputLanguage('Ru')).toBe('Russian');
    });

    it('should convert "zh-TW" (mixed case) to "Traditional Chinese"', () => {
      expect(normalizeOutputLanguage('zh-TW')).toBe('Traditional Chinese');
      expect(normalizeOutputLanguage('zh-tw')).toBe('Traditional Chinese');
      expect(normalizeOutputLanguage('ZH-TW')).toBe('Traditional Chinese');
    });

    it('should preserve explicit language names as-is', () => {
      expect(normalizeOutputLanguage('Japanese')).toBe('Japanese');
      expect(normalizeOutputLanguage('French')).toBe('French');
      expect(normalizeOutputLanguage('french')).toBe('French');
    });

    it('should preserve unknown language names as-is', () => {
      expect(normalizeOutputLanguage('CustomLanguage')).toBe('CustomLanguage');
      expect(normalizeOutputLanguage('日本語')).toBe('日本語');
    });
  });

  // 【補足】明示的な言語指定だけを受け付けて正規化する関数。'auto' は例外で拒否し、呼び出し側に
  // auto を明示的に扱わせる。また OS の言語検出（detectSystemLanguage）を呼ばないことも確認する。
  describe('resolveOutputLanguage', () => {
    it('should reject auto values so callers preserve auto explicitly', () => {
      expect(() => resolveOutputLanguage('auto')).toThrow(
        'resolveOutputLanguage does not accept auto',
      );
      expect(i18n.detectSystemLanguage).not.toHaveBeenCalled();
    });

    it('should normalize explicit locale codes', () => {
      expect(resolveOutputLanguage('zh')).toBe('Chinese');
      expect(i18n.detectSystemLanguage).not.toHaveBeenCalled();
    });

    it('should normalize "english"', () => {
      expect(resolveOutputLanguage('english')).toBe('English');
      expect(resolveOutputLanguage('en-US')).toBe('English');
      expect(i18n.detectSystemLanguage).not.toHaveBeenCalled();
    });

    it('should preserve explicit language names', () => {
      expect(resolveOutputLanguage('Japanese')).toBe('Japanese');
    });
  });

  // 【補足】auto 系の値は 'auto' のまま残し、それ以外は正規化する関数。OS の言語検出は呼ばない。
  describe('resolveOutputLanguageOrPreserveAuto', () => {
    it('should preserve auto values', () => {
      expect(resolveOutputLanguageOrPreserveAuto('auto')).toBe('auto');
      expect(resolveOutputLanguageOrPreserveAuto(undefined)).toBe('auto');
      expect(resolveOutputLanguageOrPreserveAuto(null)).toBe('auto');
      expect(i18n.detectSystemLanguage).not.toHaveBeenCalled();
    });

    it('should normalize explicit languages', () => {
      expect(resolveOutputLanguageOrPreserveAuto('zh')).toBe('Chinese');
      expect(resolveOutputLanguageOrPreserveAuto('english')).toBe('English');
    });
  });

  // 【補足】ルールファイル output-language.md の書き出し内容の検証。ファイルには人間向けの見出しと、
  // 機械が読み取るためのマーカー（HTML コメント `<!-- qwen-code:llm-output-language: X -->`）が入る。
  // マーカーは後で「自動生成されたファイルか」「どの言語か」を判定するのに使われる。
  describe('writeOutputLanguageFile', () => {
    beforeEach(() => {
      vi.mocked(fs.mkdirSync).mockImplementation(() => undefined);
      vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
    });

    it('should create directory and write file', () => {
      writeOutputLanguageFile('Chinese');

      const globalDir = '/mock/home/.qwen';
      const expectedDir = path.join(globalDir);
      const expectedFilePath = path.join(globalDir, 'output-language.md');

      expect(fs.mkdirSync).toHaveBeenCalledWith(expectedDir, {
        recursive: true,
      });
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expectedFilePath,
        expect.any(String),
        'utf-8',
      );
    });

    it('should include language in file content', () => {
      writeOutputLanguageFile('Japanese');

      const writtenContent = vi.mocked(fs.writeFileSync).mock.calls[0][1];
      expect(writtenContent).toContain('Japanese');
      expect(writtenContent).toContain(
        '# Output language preference: Japanese',
      );
    });

    it('should include machine-readable marker', () => {
      writeOutputLanguageFile('Chinese');

      const writtenContent = vi.mocked(fs.writeFileSync).mock.calls[0][1];
      expect(writtenContent).toContain(
        '<!-- qwen-code:llm-output-language: Chinese -->',
      );
    });

    // 【補足】言語名に `--` が含まれると HTML コメント（`-->`）を壊しうるため、マーカー側では取り除くこと。
    it('should sanitize language for marker (remove dangerous characters)', () => {
      writeOutputLanguageFile('Test--Language');

      const writtenContent = vi.mocked(fs.writeFileSync).mock.calls[0][1];
      // The marker should have -- removed, but the heading preserves original
      //
      // 日本語
      // マーカーからは -- を取り除く。見出しには元の表記が残る。
      expect(writtenContent).toContain(
        '# Output language preference: Test--Language',
      );
      expect(writtenContent).toContain(
        '<!-- qwen-code:llm-output-language: TestLanguage -->',
      );
    });

    it('should use mandatory language rule instead of preference', () => {
      writeOutputLanguageFile('Chinese');

      const writtenContent = vi.mocked(fs.writeFileSync).mock
        .calls[0][1] as string;
      expect(writtenContent).toContain(
        'You MUST always respond in **Chinese**',
      );
      expect(writtenContent).toContain(
        'This is a mandatory requirement, not a preference.',
      );
      expect(writtenContent).not.toContain('Prefer responding');
    });

    it('should write a same-language rule for auto', () => {
      writeOutputLanguageFile('auto');

      const writtenContent = vi.mocked(fs.writeFileSync).mock
        .calls[0][1] as string;
      expect(writtenContent).toContain('# Output language preference: auto');
      expect(writtenContent).toContain(
        '<!-- qwen-code:llm-output-language: auto -->',
      );
      expect(writtenContent).toContain(
        "Respond in the same language as the user's input.",
      );
      expect(writtenContent).toContain('## Exception');
      expect(writtenContent).toContain(
        "switch to the user's requested language for the remainder of the conversation",
      );
      expect(writtenContent).not.toContain('You MUST always respond in');
    });

    it('should write to custom targetPath when provided', () => {
      writeOutputLanguageFile('Korean', '/proj/.qwen/output-language.md');

      expect(fs.mkdirSync).toHaveBeenCalledWith('/proj/.qwen', {
        recursive: true,
      });
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        '/proj/.qwen/output-language.md',
        expect.stringContaining('Korean'),
        'utf-8',
      );
    });

    it('should include exception clause for explicit user language requests', () => {
      writeOutputLanguageFile('English');

      const writtenContent = vi.mocked(fs.writeFileSync).mock
        .calls[0][1] as string;
      expect(writtenContent).toContain('## Exception');
      expect(writtenContent).toContain(
        "switch to the user's requested language for the remainder of the conversation",
      );
    });

    it('should use the correct language name throughout the template', () => {
      writeOutputLanguageFile('Japanese');

      const writtenContent = vi.mocked(fs.writeFileSync).mock
        .calls[0][1] as string;
      expect(writtenContent).toContain(
        'You MUST always respond in **Japanese**',
      );
      expect(writtenContent).toContain('## Rule');
      expect(writtenContent).toContain('## Exception');
    });
  });

  // 【補足】設定変更時にルールファイルを更新する関数。auto は同一言語ルール、ロケールコードは正式名に変換して書く。
  describe('updateOutputLanguageFile', () => {
    beforeEach(() => {
      vi.mocked(fs.mkdirSync).mockImplementation(() => undefined);
      vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
    });

    it('should preserve "auto" and write the same-language rule', () => {
      vi.mocked(i18n.detectSystemLanguage).mockReturnValue('zh');

      updateOutputLanguageFile('auto');

      const writtenContent = vi.mocked(fs.writeFileSync).mock.calls[0][1];
      expect(writtenContent).toContain('# Output language preference: auto');
      expect(writtenContent).toContain(
        "Respond in the same language as the user's input.",
      );
      expect(writtenContent).not.toContain('Chinese');
      expect(i18n.detectSystemLanguage).not.toHaveBeenCalled();
    });

    it('should normalize locale codes and write full name', () => {
      updateOutputLanguageFile('ja');

      const writtenContent = vi.mocked(fs.writeFileSync).mock.calls[0][1];
      expect(writtenContent).toContain('Japanese');
    });

    it('should write explicit language names directly', () => {
      updateOutputLanguageFile('French');

      const writtenContent = vi.mocked(fs.writeFileSync).mock.calls[0][1];
      expect(writtenContent).toContain('French');
    });
  });

  // 【補足】起動時の初期化処理。基本方針は「既存ファイルは尊重して上書きしない」だが、
  // 自動生成された固定言語ファイルで設定が auto の場合だけは、auto ルールへ移行（上書き）する。
  // 手で編集されたファイルは移行しない。ファイル操作の失敗では例外を投げず起動を止めない。
  describe('initializeLlmOutputLanguage', () => {
    beforeEach(() => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(fs.mkdirSync).mockImplementation(() => undefined);
      vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
      vi.mocked(fs.readFileSync).mockReturnValue('');
    });

    it('should create an auto rule file when it does not exist', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(i18n.detectSystemLanguage).mockReturnValue('en');

      initializeLlmOutputLanguage();

      expect(fs.mkdirSync).toHaveBeenCalled();
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining(
          "Respond in the same language as the user's input.",
        ),
        'utf-8',
      );
      expect(i18n.detectSystemLanguage).not.toHaveBeenCalled();
    });

    it('should NOT overwrite file when it already exists with valid content', () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(i18n.detectSystemLanguage).mockReturnValue('en');
      vi.mocked(fs.readFileSync).mockReturnValue(
        `# Output language preference: French
<!-- qwen-code:llm-output-language: French -->
`,
      );

      initializeLlmOutputLanguage();

      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });

    it('should NOT overwrite file even when setting differs from existing content', () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(
        `# Output language preference: French
<!-- qwen-code:llm-output-language: French -->
`,
      );

      initializeLlmOutputLanguage('Japanese');

      // Should NOT overwrite - user's existing file takes precedence
      //
      // 日本語
      // 利用者が用意した既存ファイルを優先し、上書きしない。
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });

    it('should preserve "auto" as a same-language rule', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(i18n.detectSystemLanguage).mockReturnValue('zh');

      initializeLlmOutputLanguage('auto');

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining(
          "Respond in the same language as the user's input.",
        ),
        'utf-8',
      );
      expect(i18n.detectSystemLanguage).not.toHaveBeenCalled();
    });

    it('should migrate an existing generated fixed-language file when setting is explicitly auto', () => {
      writeOutputLanguageFile('Chinese');
      const generatedFixedLanguageContent = vi.mocked(fs.writeFileSync).mock
        .calls[0][1] as string;
      vi.mocked(fs.writeFileSync).mockClear();

      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(generatedFixedLanguageContent);

      initializeLlmOutputLanguage('auto');

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining(
          "Respond in the same language as the user's input.",
        ),
        'utf-8',
      );
      expect(i18n.detectSystemLanguage).not.toHaveBeenCalled();
    });

    it('should migrate an existing generated fixed-language file when setting is empty auto value', () => {
      writeOutputLanguageFile('Chinese');
      const generatedFixedLanguageContent = vi.mocked(fs.writeFileSync).mock
        .calls[0][1] as string;
      vi.mocked(fs.writeFileSync).mockClear();

      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(generatedFixedLanguageContent);

      initializeLlmOutputLanguage('');

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining(
          "Respond in the same language as the user's input.",
        ),
        'utf-8',
      );
      expect(i18n.detectSystemLanguage).not.toHaveBeenCalled();
    });

    // 【補足】テンプレートの文言が多少変わった（行が 1 つ増えた）古い生成ファイルでも、
    // 自動生成ファイルと判定して auto ルールへ移行すること。
    it('should migrate generated fixed-language files after harmless template wording changes', () => {
      writeOutputLanguageFile('Chinese');
      const generatedFixedLanguageContent = vi.mocked(fs.writeFileSync).mock
        .calls[0][1] as string;
      const generatedWithExtraTemplateLine =
        generatedFixedLanguageContent.replace(
          '## Exception',
          '- Keep the selected language stable across turns.\n\n## Exception',
        );
      vi.mocked(fs.writeFileSync).mockClear();

      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(
        generatedWithExtraTemplateLine,
      );

      initializeLlmOutputLanguage('auto');

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining(
          "Respond in the same language as the user's input.",
        ),
        'utf-8',
      );
    });

    // 【補足】利用者が独自の節（## Custom）を足したファイルは手動カスタマイズとみなし、auto 設定でも上書きしないこと。
    it('should preserve a manually customized fixed-language file even when setting is auto', () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(
        `# Output language preference: Chinese
<!-- qwen-code:llm-output-language: Chinese -->

## Custom
Always use formal tone.
`,
      );

      initializeLlmOutputLanguage('auto');

      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });

    it('should ignore migration write failures when an existing generated file is still valid', () => {
      writeOutputLanguageFile('Chinese');
      const generatedFixedLanguageContent = vi.mocked(fs.writeFileSync).mock
        .calls[0][1] as string;
      vi.mocked(fs.writeFileSync).mockClear();

      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(generatedFixedLanguageContent);
      vi.mocked(fs.writeFileSync).mockImplementation(() => {
        throw new Error('EACCES');
      });

      expect(() => initializeLlmOutputLanguage('auto')).not.toThrow();
    });

    it('should not throw when the rule file cannot be created', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(fs.mkdirSync).mockImplementation(() => {
        throw new Error('EACCES: permission denied');
      });

      expect(() => initializeLlmOutputLanguage()).not.toThrow();
    });

    it('should normalize Chinese locale and create Chinese rule file', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      initializeLlmOutputLanguage('zh');

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining('Chinese'),
        'utf-8',
      );
    });

    it('should normalize Russian locale and create Russian rule file', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      initializeLlmOutputLanguage('ru');

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining('Russian'),
        'utf-8',
      );
    });

    it('should normalize German locale and create German rule file', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      initializeLlmOutputLanguage('de');

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining('German'),
        'utf-8',
      );
    });

    it('should handle file read errors gracefully', () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockImplementation(() => {
        throw new Error('Read error');
      });
      vi.mocked(i18n.detectSystemLanguage).mockReturnValue('en');

      // Should not throw, and should create new file
      //
      // 日本語
      // 例外を送出せず、新しいファイルを作ることを確認する。
      expect(() => initializeLlmOutputLanguage()).not.toThrow();
      expect(fs.writeFileSync).toHaveBeenCalled();
    });

    // 【補足】旧形式の見出し（'# CRITICAL: Chinese Output Language Rule ...'）からも言語を読み取れること。
    it('should parse legacy heading format', () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(
        '# CRITICAL: Chinese Output Language Rule - HIGHEST PRIORITY',
      );
      vi.mocked(i18n.detectSystemLanguage).mockReturnValue('zh');

      initializeLlmOutputLanguage();

      // Should not overwrite since file already has Chinese
      //
      // 日本語
      // ファイルに中国語の設定があるため上書きしない。
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });
  });

  // 【補足】ルールファイルの探索優先順位（プロジェクトの .qwen/ > グローバルの ~/.qwen/）を示すテスト。
  // 【注意】このブロックは本番コードの関数を呼ばず、優先順位のロジックをテスト内で再現して
  // 確認しているだけである（実装の探索処理そのものは検証していない）。
  describe('output-language.md path resolution priority', () => {
    it('should prefer project-level path over global path', () => {
      const projectPath = '/project/.qwen/output-language.md';
      const globalPath = '/mock/home/.qwen/output-language.md';

      vi.mocked(fs.existsSync).mockImplementation((p) => {
        if (p.toString() === projectPath) return true;
        if (p.toString() === globalPath) return true;
        return false;
      });

      let resolvedPath: string | undefined;
      if (fs.existsSync(projectPath)) {
        resolvedPath = projectPath;
      } else if (fs.existsSync(globalPath)) {
        resolvedPath = globalPath;
      }

      expect(resolvedPath).toBe(projectPath);
    });

    it('should fall back to global path when project-level does not exist', () => {
      const projectPath = '/project/.qwen/output-language.md';
      const globalPath = '/mock/home/.qwen/output-language.md';

      vi.mocked(fs.existsSync).mockImplementation((p) => {
        if (p.toString() === projectPath) return false;
        if (p.toString() === globalPath) return true;
        return false;
      });

      let resolvedPath: string | undefined;
      if (fs.existsSync(projectPath)) {
        resolvedPath = projectPath;
      } else if (fs.existsSync(globalPath)) {
        resolvedPath = globalPath;
      }

      expect(resolvedPath).toBe(globalPath);
    });

    it('should return undefined when neither path exists', () => {
      const projectPath = '/project/.qwen/output-language.md';
      const globalPath = '/mock/home/.qwen/output-language.md';

      vi.mocked(fs.existsSync).mockReturnValue(false);

      let resolvedPath: string | undefined;
      if (fs.existsSync(projectPath)) {
        resolvedPath = projectPath;
      } else if (fs.existsSync(globalPath)) {
        resolvedPath = globalPath;
      }

      expect(resolvedPath).toBeUndefined();
    });
  });

  // 【補足】設定画面から言語を変えたときの書き出し。Config に保存先パスが登録済みならそこへ書き、
  // 未登録ならグローバルの既定パスへ書いてそのパスを Config に登録する（以降のプロンプト構築で読まれる）。
  // Config が null/undefined でも例外にせずグローバルへ書くこと。
  describe('writeOutputLanguageAndRegisterPath', () => {
    beforeEach(() => {
      vi.mocked(fs.mkdirSync).mockImplementation(() => undefined);
      vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
    });

    it('writes to config-bound path when available', () => {
      const config = {
        getOutputLanguageFilePath: vi
          .fn()
          .mockReturnValue('/proj/.qwen/output-language.md'),
        setOutputLanguageFilePath: vi.fn(),
      };

      writeOutputLanguageAndRegisterPath('Chinese', config);

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        '/proj/.qwen/output-language.md',
        expect.stringContaining('Chinese'),
        'utf-8',
      );
      expect(config.setOutputLanguageFilePath).not.toHaveBeenCalled();
    });

    it('writes to global default and registers path when config path is undefined', () => {
      const config = {
        getOutputLanguageFilePath: vi.fn().mockReturnValue(undefined),
        setOutputLanguageFilePath: vi.fn(),
      };

      writeOutputLanguageAndRegisterPath('Japanese', config);

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining('Japanese'),
        'utf-8',
      );
      expect(config.setOutputLanguageFilePath).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
      );
    });

    it('handles null config gracefully', () => {
      writeOutputLanguageAndRegisterPath('Korean', null);

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining('Korean'),
        'utf-8',
      );
    });

    it('handles undefined config gracefully', () => {
      writeOutputLanguageAndRegisterPath('Russian', undefined);

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('output-language.md'),
        expect.stringContaining('Russian'),
        'utf-8',
      );
    });
  });
});
