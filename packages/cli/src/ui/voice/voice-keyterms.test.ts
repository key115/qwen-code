/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { LoadedSettings } from '../../config/settings.js';
import { buildVoiceKeyterms } from './voice-keyterms.js';

// 【補足】このファイルの役割: buildVoiceKeyterms()（実装は services/voice-keyterms.ts）のテスト。
// この関数は音声認識（ASR）の精度を上げる「キーターム（専門用語のヒント）」一覧を作り、
// services/voice-transcriber.ts から ASR プロバイダーへ送られる。内容は
// 組み込みのグローバル語（TypeScript, worktree など）＋ ユーザーが用意したキーターム・ファイル。
// ファイルは外部（ASR サービス）へ送信されるため、秘密情報の流出を防ぐセキュリティ制約が多い:
// 信頼済みワークスペースのみ、シンボリックリンク/ハードリンク拒否、ワークスペース外への脱出拒否、
// ワークスペース設定（リポジトリに含まれ得る）由来のパス指定は無視、サイズ・件数の上限。
// 実際の一時ディレクトリにファイルを作って検証する（fs はモックしない）。

/** Minimal LoadedSettings stand-in: buildVoiceKeyterms reads only these. （最小限の LoadedSettings の代用品。buildVoiceKeyterms が読むのはこれらだけ。） */
// 【補足】keytermsFile = ユーザー設定、systemKeytermsFile = システム設定、workspaceKeytermsFile = ワークスペース設定
// それぞれの voice.keytermsFile を表す。`as unknown as LoadedSettings` は、必要な一部だけを持つオブジェクトを
// 型チェックを迂回して LoadedSettings として扱うための二段階の型アサーション。
function makeSettings(
  workspaceDir: string,
  opts: {
    keytermsFile?: string;
    systemKeytermsFile?: string;
    workspaceKeytermsFile?: string;
    isTrusted?: boolean;
  } = {},
): LoadedSettings {
  const {
    keytermsFile,
    systemKeytermsFile,
    workspaceKeytermsFile,
    isTrusted = true,
  } = opts;
  const voiceSettings = keytermsFile ? { voice: { keytermsFile } } : undefined;
  const systemVoiceSettings = systemKeytermsFile
    ? { voice: { keytermsFile: systemKeytermsFile } }
    : undefined;
  const workspaceVoiceSettings = workspaceKeytermsFile
    ? { voice: { keytermsFile: workspaceKeytermsFile } }
    : undefined;
  return {
    isTrusted,
    workspace: {
      path: path.join(workspaceDir, '.qwen', 'settings.json'),
      settings: { general: workspaceVoiceSettings },
    },
    system: { settings: { general: systemVoiceSettings } },
    user: { settings: { general: voiceSettings } },
    merged: {
      general: workspaceVoiceSettings ?? voiceSettings ?? {},
    },
  } as unknown as LoadedSettings;
}

describe('buildVoiceKeyterms', () => {
  it('returns the static global vocabulary', () => {
    const terms = buildVoiceKeyterms();
    expect(terms).toContain('TypeScript');
    expect(terms).toContain('worktree');
  });

  // 【補足】プライバシー確認: プロジェクト名やブランチ名などのメタデータを自動で集めて送らないこと。
  it('does not include project- or branch-derived terms (no metadata sent)', () => {
    const terms = buildVoiceKeyterms();
    expect(terms).not.toContain('qwen-code');
    expect(terms).not.toContain('mvp');
  });

  // 【補足】ユーザー定義のキーターム・ファイルに関するテスト群。各テストで一時ワークスペースと .qwen ディレクトリを作り、後で削除する。
  describe('custom keyterms file', () => {
    let workspaceDir: string;
    let qwenDir: string;

    beforeEach(() => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-keyterms-'));
      qwenDir = path.join(workspaceDir, '.qwen');
      fs.mkdirSync(qwenDir, { recursive: true });
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    });

    it('auto-loads .qwen/voice-keyterms.txt and merges with the globals', () => {
      fs.writeFileSync(
        path.join(qwenDir, 'voice-keyterms.txt'),
        'Kubernetes\nGraphQL\n',
      );
      const terms = buildVoiceKeyterms(makeSettings(workspaceDir));
      expect(terms).toContain('Kubernetes');
      expect(terms).toContain('GraphQL');
      expect(terms).toContain('TypeScript'); // globals still present （グローバル語も残っている）
    });

    // 【補足】行頭（空白の後を含む）の # だけをコメントとみなし、行の途中の #（"Issue #42"、"C#"）は語の一部として残す。
    it('ignores blank lines and whole-line "#" comments', () => {
      fs.writeFileSync(
        path.join(qwenDir, 'voice-keyterms.txt'),
        '# project terms\n\n  Kubernetes # container orchestration  \nIssue #42\nPR #5817\nC#\nF#\n   # indented comment\n',
      );
      const terms = buildVoiceKeyterms(makeSettings(workspaceDir));
      expect(terms).toContain('Kubernetes # container orchestration');
      expect(terms).toContain('Issue #42');
      expect(terms).toContain('PR #5817');
      expect(terms).toContain('C#');
      expect(terms).toContain('F#');
      expect(terms).not.toContain('C');
      expect(terms).not.toContain('F');
      expect(terms).not.toContain('Kubernetes');
      expect(terms).not.toContain('Issue');
      expect(terms).not.toContain('PR');
      expect(terms).not.toContain('# project terms');
      expect(terms).not.toContain('# indented comment');
    });

    it('honors an explicit absolute keytermsFile over auto-discovery', () => {
      // Auto-discovery file would yield "Auto"; the explicit one wins.
      // 自動検出のファイルなら "Auto" になるが、明示指定したファイルが優先される。
      fs.writeFileSync(path.join(qwenDir, 'voice-keyterms.txt'), 'Auto\n');
      const explicit = path.join(workspaceDir, 'glossary.txt');
      fs.writeFileSync(explicit, 'Explicit\n');
      const terms = buildVoiceKeyterms(
        makeSettings(workspaceDir, { keytermsFile: explicit }),
      );
      expect(terms).toContain('Explicit');
      expect(terms).not.toContain('Auto');
    });

    // 【補足】ユーザー自身の設定（~/.qwen/settings.json）で指定したパスは信頼できるので、ワークスペース外でも読む。
    it('honors a user-scoped absolute keytermsFile outside the workspace', () => {
      const outsideDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'voice-keyterms-outside-'),
      );
      const explicit = path.join(outsideDir, 'glossary.txt');
      fs.writeFileSync(explicit, 'OutsideUserTerm\n');
      try {
        const terms = buildVoiceKeyterms(
          makeSettings(workspaceDir, { keytermsFile: explicit }),
        );
        expect(terms).toContain('OutsideUserTerm');
      } finally {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    });

    it('honors an explicit relative keytermsFile over auto-discovery', () => {
      fs.writeFileSync(path.join(qwenDir, 'voice-keyterms.txt'), 'Auto\n');
      fs.writeFileSync(path.join(workspaceDir, 'rel.txt'), 'RelativeWins\n');
      const terms = buildVoiceKeyterms(
        makeSettings(workspaceDir, { keytermsFile: 'rel.txt' }),
      );
      expect(terms).toContain('RelativeWins');
      expect(terms).not.toContain('Auto');
    });

    it('resolves a relative keytermsFile from the workspace root', () => {
      fs.writeFileSync(path.join(workspaceDir, 'terms.txt'), 'RelativeTerm\n');
      const terms = buildVoiceKeyterms(
        makeSettings(workspaceDir, { keytermsFile: 'terms.txt' }),
      );
      expect(terms).toContain('RelativeTerm');
    });

    // 【補足】`~/` をホームディレクトリに展開する。HOME（Unix）と USERPROFILE（Windows）を一時ディレクトリに差し替えて確認。
    it('expands a tilde-prefixed keytermsFile', () => {
      vi.stubEnv('HOME', workspaceDir);
      vi.stubEnv('USERPROFILE', workspaceDir);
      fs.writeFileSync(path.join(workspaceDir, 'terms.txt'), 'HomeTerm\n');
      const terms = buildVoiceKeyterms(
        makeSettings(workspaceDir, { keytermsFile: '~/terms.txt' }),
      );
      expect(terms).toContain('HomeTerm');
    });

    it('honors a system-scoped keytermsFile setting', () => {
      const systemFile = path.join(workspaceDir, 'system-terms.txt');
      fs.writeFileSync(systemFile, 'SystemTerm\n');
      const terms = buildVoiceKeyterms(
        makeSettings(workspaceDir, { systemKeytermsFile: systemFile }),
      );
      expect(terms).toContain('SystemTerm');
    });

    // 【補足】優先順位: システム設定 → ユーザー設定。システム設定のファイルが使えない（ワークスペース外で拒否 /
    // 語が 0 件）場合はユーザー設定のファイルにフォールバックする。
    it('prefers system-scoped keytermsFile over user-scoped keytermsFile', () => {
      const systemFile = path.join(workspaceDir, 'system-terms.txt');
      const userFile = path.join(workspaceDir, 'user-terms.txt');
      fs.writeFileSync(systemFile, 'SystemTerm\n');
      fs.writeFileSync(userFile, 'UserTerm\n');
      const terms = buildVoiceKeyterms(
        makeSettings(workspaceDir, {
          systemKeytermsFile: systemFile,
          keytermsFile: userFile,
        }),
      );
      expect(terms).toContain('SystemTerm');
      expect(terms).not.toContain('UserTerm');
    });

    it('does not read a system-scoped absolute keytermsFile outside the workspace', () => {
      const outsideDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'voice-keyterms-outside-'),
      );
      const secret = path.join(outsideDir, 'secret.txt');
      fs.writeFileSync(secret, 'SystemScopeSecret\n');
      try {
        const terms = buildVoiceKeyterms(
          makeSettings(workspaceDir, { systemKeytermsFile: secret }),
        );
        expect(terms).not.toContain('SystemScopeSecret');
        expect(terms).toContain('TypeScript'); // globals only （組み込みのグローバル語のみ）
      } finally {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    });

    it('falls back to a user-scoped keytermsFile when the system path is rejected', () => {
      const outsideDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'voice-keyterms-outside-'),
      );
      const systemSecret = path.join(outsideDir, 'secret.txt');
      const userFile = path.join(workspaceDir, 'user-terms.txt');
      fs.writeFileSync(systemSecret, 'SystemScopeSecret\n');
      fs.writeFileSync(userFile, 'UserFallbackTerm\n');
      try {
        const terms = buildVoiceKeyterms(
          makeSettings(workspaceDir, {
            systemKeytermsFile: systemSecret,
            keytermsFile: userFile,
          }),
        );
        expect(terms).toContain('UserFallbackTerm');
        expect(terms).not.toContain('SystemScopeSecret');
      } finally {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    });

    it('falls back to a user-scoped keytermsFile when the system file has no terms', () => {
      const systemFile = path.join(workspaceDir, 'system-terms.txt');
      const userFile = path.join(workspaceDir, 'user-terms.txt');
      fs.writeFileSync(systemFile, '# comments only\n\n');
      fs.writeFileSync(userFile, 'UserFallbackTerm\n');
      const terms = buildVoiceKeyterms(
        makeSettings(workspaceDir, {
          systemKeytermsFile: systemFile,
          keytermsFile: userFile,
        }),
      );
      expect(terms).toContain('UserFallbackTerm');
    });

    // 【補足】大文字小文字を区別せず重複除去し、グローバル語側の表記（TypeScript）を残す。
    it('dedupes case-insensitively and keeps the global casing', () => {
      fs.writeFileSync(
        path.join(qwenDir, 'voice-keyterms.txt'),
        'typescript\nKubernetes\n',
      );
      const terms = buildVoiceKeyterms(makeSettings(workspaceDir));
      expect(terms).toContain('TypeScript');
      expect(terms).not.toContain('typescript');
      expect(
        terms.filter((t) => t.toLowerCase() === 'typescript'),
      ).toHaveLength(1);
    });

    it('falls back to the globals when the file is missing', () => {
      const terms = buildVoiceKeyterms(
        makeSettings(workspaceDir, { keytermsFile: 'does-not-exist.txt' }),
      );
      expect(terms).toContain('TypeScript');
      expect(terms).toContain('worktree');
    });

    // 【補足】上限の検証: 最大 200 語、かつ空白区切りで連結した長さが 2000 以内。
    // ASR のリクエストに載せるヒントが大きくなりすぎないようにするため。
    it('caps by term count for a file of many short terms', () => {
      const many = Array.from({ length: 1000 }, (_, i) => `term${i}`).join(
        '\n',
      );
      fs.writeFileSync(path.join(qwenDir, 'voice-keyterms.txt'), many);
      const terms = buildVoiceKeyterms(makeSettings(workspaceDir));
      expect(terms).toHaveLength(200);
      expect(terms.join(' ').length).toBeLessThanOrEqual(2000);
    });

    it('caps by total byte length for a file of few long terms', () => {
      // 40 × 80-char terms blow the 2000-char budget long before the 200-term
      // count cap, so the byte budget must bind.
      // 80 文字の語が 40 個あれば、200 語の件数上限より先に 2000 文字の予算を超える。
      // よってここではバイト数の上限が効くはず。
      const long = Array.from(
        { length: 40 },
        (_, i) => `t${i}_${'x'.repeat(76)}`,
      ).join('\n');
      fs.writeFileSync(path.join(qwenDir, 'voice-keyterms.txt'), long);
      const terms = buildVoiceKeyterms(makeSettings(workspaceDir));
      const userTerms = terms.filter((term) => term.startsWith('t'));
      expect(terms.join(' ').length).toBeLessThanOrEqual(2000);
      expect(userTerms.length).toBeLessThan(40); // not all long terms fit （長い語は全部は入らない）
      expect(userTerms.length).toBeGreaterThan(0); // some user terms past globals （グローバル語の後にユーザー語もいくつか入る）
    });

    // 【補足】中国語などの非 ASCII 文字は UTF-8 で 1 文字 3 バイトになるため、文字数ではなくバイト数で上限を判定することを確認する。
    it('caps non-ASCII keyterms by UTF-8 byte length', () => {
      const cjkTerms = Array.from(
        { length: 80 },
        (_, i) => `术语${i}_${'测'.repeat(10)}`,
      ).join('\n');
      fs.writeFileSync(path.join(qwenDir, 'voice-keyterms.txt'), cjkTerms);
      const terms = buildVoiceKeyterms(makeSettings(workspaceDir));
      const joined = terms.join(' ');
      expect(Buffer.byteLength(joined, 'utf8')).toBeLessThanOrEqual(2000);
      expect(joined.length).toBeLessThanOrEqual(2000);
      expect(terms.some((term) => term.startsWith('术语'))).toBe(true);
    });

    // 【補足】予算を超える語が来ても打ち切らず、その語だけ飛ばして後続の短い語は入れる。
    it('skips over a term that exceeds the remaining byte budget', () => {
      fs.writeFileSync(
        path.join(qwenDir, 'voice-keyterms.txt'),
        `${'x'.repeat(2200)}\nShortTerm\n`,
      );
      const terms = buildVoiceKeyterms(makeSettings(workspaceDir));
      expect(terms).toContain('ShortTerm');
      expect(terms.join(' ').length).toBeLessThanOrEqual(2000);
    });

    // 【補足】ここから下はセキュリティ関連。信頼されていないワークスペース（clone したばかりの第三者のリポジトリ等）では
    // ファイルを読まない。悪意あるリポジトリが仕込んだファイルの内容を外部の ASR サービスへ送らせないため。
    it('does not read a keyterms file in an untrusted workspace', () => {
      fs.writeFileSync(
        path.join(qwenDir, 'voice-keyterms.txt'),
        'ShouldNotLoad\n',
      );
      const terms = buildVoiceKeyterms(
        makeSettings(workspaceDir, { isTrusted: false }),
      );
      expect(terms).not.toContain('ShouldNotLoad');
      expect(terms).toContain('TypeScript'); // globals still returned （グローバル語は返される）
    });

    // 【補足】.qwen/voice-keyterms.txt を秘密ファイル（例: ~/.ssh/id_rsa）へのシンボリックリンクにして
    // 内容を外部へ送らせる（exfiltration）攻撃を防ぐ。ハードリンク（リンク数 nlink > 1）や、
    // .qwen ディレクトリ自体のシンボリックリンクも拒否する。
    it('does not follow a symlinked keyterms file (no secret exfiltration)', () => {
      const secret = path.join(workspaceDir, 'secret.txt');
      fs.writeFileSync(secret, 'SECRETKEYMATERIAL\n');
      fs.symlinkSync(secret, path.join(qwenDir, 'voice-keyterms.txt'));
      const terms = buildVoiceKeyterms(makeSettings(workspaceDir));
      expect(terms).not.toContain('SECRETKEYMATERIAL');
      expect(terms).toContain('TypeScript'); // globals only （組み込みのグローバル語のみ）
    });

    it('does not read a hard-linked keyterms file', () => {
      const secret = path.join(workspaceDir, 'secret.txt');
      fs.writeFileSync(secret, 'HardLinkSecret\n');
      fs.linkSync(secret, path.join(qwenDir, 'voice-keyterms.txt'));
      const terms = buildVoiceKeyterms(makeSettings(workspaceDir));
      expect(terms).not.toContain('HardLinkSecret');
      expect(terms).toContain('TypeScript'); // globals only （組み込みのグローバル語のみ）
    });

    it('does not follow a symlinked explicit keytermsFile', () => {
      const secret = path.join(workspaceDir, 'secret.txt');
      const link = path.join(workspaceDir, 'terms-link.txt');
      fs.writeFileSync(secret, 'SECRETKEYMATERIAL\n');
      fs.symlinkSync(secret, link);
      const terms = buildVoiceKeyterms(
        makeSettings(workspaceDir, { keytermsFile: link }),
      );
      expect(terms).not.toContain('SECRETKEYMATERIAL');
      expect(terms).toContain('TypeScript'); // globals only （組み込みのグローバル語のみ）
    });

    it('does not load the default file through a symlinked .qwen directory', () => {
      const outsideDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'voice-keyterms-outside-'),
      );
      fs.rmSync(qwenDir, { recursive: true, force: true });
      fs.writeFileSync(
        path.join(outsideDir, 'voice-keyterms.txt'),
        'SECRETKEYMATERIAL\n',
      );
      fs.symlinkSync(outsideDir, qwenDir);
      try {
        const terms = buildVoiceKeyterms(makeSettings(workspaceDir));
        expect(terms).not.toContain('SECRETKEYMATERIAL');
        expect(terms).toContain('TypeScript'); // globals only （組み込みのグローバル語のみ）
      } finally {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    });

    // 【補足】`../../secret.txt` のような相対パスでワークスペースの外へ抜け出す（パストラバーサル）ことを防ぐ。
    it('does not let relative keytermsFile escape the workspace root', () => {
      const outsideDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'voice-keyterms-outside-'),
      );
      fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'EscapedTerm\n');
      try {
        const relativeEscape = path.relative(
          workspaceDir,
          path.join(outsideDir, 'secret.txt'),
        );
        const terms = buildVoiceKeyterms(
          makeSettings(workspaceDir, { keytermsFile: relativeEscape }),
        );
        expect(terms).not.toContain('EscapedTerm');
        expect(terms).toContain('TypeScript'); // globals only （組み込みのグローバル語のみ）
      } finally {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    });

    // 【補足】ワークスペース設定（.qwen/settings.json）はリポジトリに含まれて第三者が書けるため、
    // そこでの keytermsFile 指定は無視する。
    it('ignores workspace-scoped keytermsFile settings', () => {
      const secret = path.join(workspaceDir, 'secret.txt');
      fs.writeFileSync(secret, 'SECRETKEYMATERIAL\n');
      const terms = buildVoiceKeyterms(
        makeSettings(workspaceDir, { workspaceKeytermsFile: secret }),
      );
      expect(terms).not.toContain('SECRETKEYMATERIAL');
      expect(terms).toContain('TypeScript'); // globals only （組み込みのグローバル語のみ）
    });

    // 【補足】64KB を超えるファイルは丸ごと無視する（巨大ファイルの読み込みによる遅延やメモリ消費を防ぐ）。
    it('ignores a keyterms file larger than the size cap', () => {
      const huge = `HugeTermMarker\n${'x\n'.repeat(40 * 1024)}`; // > 64 KB （64KB 超）
      fs.writeFileSync(path.join(qwenDir, 'voice-keyterms.txt'), huge);
      const terms = buildVoiceKeyterms(makeSettings(workspaceDir));
      expect(terms).not.toContain('HugeTermMarker');
      expect(terms).toContain('TypeScript'); // globals only （組み込みのグローバル語のみ）
    });
  });
});
