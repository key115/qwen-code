/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: subagents/agent-frontmatter-schema.ts の単体テスト。宣言型エージェント
// （`.qwen/agents/<name>.md` の YAML frontmatter）の各フィールドを解析する定数・パーサーを検証する。
// このスキーマは Claude Code（CC）2.1.168 のエージェント定義と互換にしてあり、テスト名に出てくる
// DL7 / kc / _Y / gS8 / TKO などは Claude Code 内部の（難読化された）識別子名。対応関係は
// docs/design/declarative-agents-port.md を参照。方針は「不正な任意フィールドは例外にせず undefined にする（寛容）」。
// 主な利用元は subagents/subagent-manager.ts（エージェント定義ファイルの読み込み）。
import { describe, it, expect } from 'vitest';
import {
  PERMISSION_MODE_VALUES,
  COLOR_VALUES,
  claudePermissionModeToApprovalMode,
  parseAgentExecutor,
  parseAgentHooks,
  parseAgentMcpServers,
  parseMaxTurns,
  isPermissionMode,
  isColor,
} from './agent-frontmatter-schema.js';

describe('agent-frontmatter-schema', () => {
  // 【補足】列挙値の並びまで完全一致で固定し、Claude Code 側との互換性が崩れたらすぐ気づけるようにする。
  describe('enum constants — Claude Code 2.1.168 parity', () => {
    it('PERMISSION_MODE_VALUES matches DL7 $E / kc constant exactly', () => {
      expect([...PERMISSION_MODE_VALUES]).toEqual([
        'acceptEdits',
        'auto',
        'bypassPermissions',
        'default',
        'dontAsk',
        'plan',
      ]);
    });

    it('COLOR_VALUES matches CC _Y allowlist exactly', () => {
      expect([...COLOR_VALUES]).toEqual([
        'red',
        'blue',
        'green',
        'yellow',
        'purple',
        'orange',
        'pink',
        'cyan',
      ]);
    });
  });

  // 【補足】Claude Code の permissionMode を Qwen Code の承認モード（ApprovalMode: default / plan / auto-edit / yolo）へ
  // 変換する橋渡し関数のテスト。CC の定義ファイルをそのまま使ったときの権限の強さが変わらないことが重要。
  describe('claudePermissionModeToApprovalMode bridge', () => {
    it('maps all 6 CC permissionMode values', () => {
      expect(claudePermissionModeToApprovalMode('default')).toBe('default');
      expect(claudePermissionModeToApprovalMode('plan')).toBe('plan');
      expect(claudePermissionModeToApprovalMode('acceptEdits')).toBe(
        'auto-edit',
      );
      expect(claudePermissionModeToApprovalMode('auto')).toBe('auto-edit');
      expect(claudePermissionModeToApprovalMode('bypassPermissions')).toBe(
        'yolo',
      );
      expect(claudePermissionModeToApprovalMode('dontAsk')).toBe('default');
    });

    it('returns undefined for unknown permissionMode', () => {
      expect(claudePermissionModeToApprovalMode('not-a-mode')).toBeUndefined();
      expect(claudePermissionModeToApprovalMode('')).toBeUndefined();
      expect(claudePermissionModeToApprovalMode(undefined)).toBeUndefined();
    });

    it('does not walk the prototype chain for `__proto__` / `constructor`', () => {
      // Implemented with `Map.get`, not a plain object lookup, so prototype
      // keys cannot return Object.prototype / Function constructor.
      //
      // 日本語
      // 通常のオブジェクトのプロパティー検索ではなく、Map.get で実装しています。
      // プロトタイプにあるキーで Object.prototype や Function のコンストラクターが返ることはありません。
      expect(claudePermissionModeToApprovalMode('__proto__')).toBeUndefined();
      expect(claudePermissionModeToApprovalMode('constructor')).toBeUndefined();
      expect(
        claudePermissionModeToApprovalMode('hasOwnProperty'),
      ).toBeUndefined();
      expect(claudePermissionModeToApprovalMode('toString')).toBeUndefined();
    });

    it('preserves restrictive intent of dontAsk by mapping to default', () => {
      // dontAsk in CC denies any tool call that would prompt the user.
      // We map to `default` (which also requires approval) rather than
      // `auto-edit` (which auto-approves). This preserves the restrictive
      // intent.
      //
      // 日本語
      // Claude Code の dontAsk は、ユーザー確認が必要なツール呼び出しを拒否します。
      // 対応する設定は、同じく承認を必要とする default です。
      // 自動承認する auto-edit は使わず、
      // 元の制約を維持します。
      expect(claudePermissionModeToApprovalMode('dontAsk')).toBe('default');
    });
  });

  // 【補足】maxTurns（サブエージェントの最大ターン数）は数値でも数値文字列（'50'）でも受け付ける。
  // 正の整数以外は undefined（＝指定なし扱い）にし、例外にはしない。
  describe('parseMaxTurns — DL7 number-or-numeric-string lenience', () => {
    it('accepts positive integer number', () => {
      expect(parseMaxTurns(50)).toBe(50);
    });

    it('accepts positive integer string', () => {
      expect(parseMaxTurns('50')).toBe(50);
    });

    it('returns undefined for zero or negative numbers', () => {
      expect(parseMaxTurns(0)).toBeUndefined();
      expect(parseMaxTurns(-1)).toBeUndefined();
    });

    it('returns undefined for non-integer numbers', () => {
      expect(parseMaxTurns(5.5)).toBeUndefined();
    });

    it('returns undefined for non-numeric strings', () => {
      expect(parseMaxTurns('many')).toBeUndefined();
      expect(parseMaxTurns('')).toBeUndefined();
    });

    it('returns undefined for null / undefined / non-numeric types', () => {
      expect(parseMaxTurns(undefined)).toBeUndefined();
      expect(parseMaxTurns(null)).toBeUndefined();
      expect(parseMaxTurns(true)).toBeUndefined();
      expect(parseMaxTurns({})).toBeUndefined();
    });
  });

  // 【補足】型ガード（type guard）: `v is PermissionModeValue` のような戻り値型を持つ関数で、true のとき
  // 呼び出し側で値の型が絞り込まれる。Java の instanceof チェック後のキャストに相当する仕組み。
  describe('type guards', () => {
    it('isPermissionMode — accepts every PERMISSION_MODE_VALUES, rejects others', () => {
      for (const v of PERMISSION_MODE_VALUES) {
        expect(isPermissionMode(v)).toBe(true);
      }
      expect(isPermissionMode('not-a-mode')).toBe(false);
      expect(isPermissionMode('')).toBe(false);
      expect(isPermissionMode(undefined)).toBe(false);
    });

    it('isColor — accepts every COLOR_VALUES, rejects others (CC silently drops)', () => {
      for (const v of COLOR_VALUES) {
        expect(isColor(v)).toBe(true);
      }
      expect(isColor('magenta')).toBe(false);
      expect(isColor('white')).toBe(false);
      expect(isColor(undefined)).toBe(false);
    });
  });

  // 【補足】エージェント定義の mcpServers（そのエージェント専用の MCP サーバー設定）の浅い（shallow）検証。
  // 中身の詳細は後段に任せ、ここでは「オブジェクトのオブジェクト」という形だけを確認する。
  describe('parseAgentMcpServers — CC gS8 shallow validation', () => {
    it('keeps a record-of-records as-is', () => {
      const input = {
        filesystem: { type: 'stdio', command: 'node' },
        github: { type: 'http', url: 'https://example.com' },
      };
      expect(parseAgentMcpServers(input)).toEqual(input);
    });

    it('drops scalar / array entries inside the record', () => {
      const input = {
        good: { type: 'stdio', command: 'node' },
        scalarBad: 'a-string',
        arrayBad: [1, 2, 3],
        nullBad: null,
      };
      expect(parseAgentMcpServers(input)).toEqual({
        good: { type: 'stdio', command: 'node' },
      });
    });

    it('returns undefined for non-object top-level', () => {
      expect(parseAgentMcpServers(undefined)).toBeUndefined();
      expect(parseAgentMcpServers(null)).toBeUndefined();
      expect(parseAgentMcpServers('a-string')).toBeUndefined();
      expect(parseAgentMcpServers(['arr'])).toBeUndefined();
      expect(parseAgentMcpServers(42)).toBeUndefined();
    });

    it('returns undefined when no entries survive shape filtering', () => {
      const input = { onlyBad: 'string', alsoBad: [1] };
      expect(parseAgentMcpServers(input)).toBeUndefined();
    });

    it('returns undefined for an empty record', () => {
      expect(parseAgentMcpServers({})).toBeUndefined();
    });

    it('returns a null-prototype object so a literal __proto__ key cannot pollute the prototype chain', () => {
      // The repo's yaml-parser wraps parsed objects in `Object.create(null)`
      // (see `yaml-parser.ts:stripNullValues`), which lets a literal YAML key
      // of `__proto__` survive as an own property instead of triggering the
      // `Object.prototype` setter. Reproduce that input shape exactly here —
      // an object-literal `{ __proto__: X }` invokes the setter instead of
      // defining an own property, which is NOT what `yaml.parse` produces.
      //
      // 日本語
      // このリポジトリの yaml-parser は解析結果を `Object.create(null)` で包む（`yaml-parser.ts:stripNullValues` 参照）。
      // そのため YAML のキー `__proto__` は `Object.prototype` のセッターを起動せず、自身のプロパティとして残る。
      // ここではその入力の形を正確に再現する — オブジェクトリテラル `{ __proto__: X }` は自身のプロパティを
      // 定義せずセッターを起動してしまい、`yaml.parse` が生成するものとは異なるため使わない。
      // 【補足】プロトタイプ汚染（prototype pollution）: JS のオブジェクトはプロトタイプ連鎖で親のプロパティを
      // 継承するため、`__proto__` を書き換えられると無関係なオブジェクトの挙動まで変わる攻撃になる。
      const input = Object.create(null) as Record<string, unknown>;
      input['good'] = { type: 'stdio', command: 'good' };
      input['__proto__'] = { type: 'stdio', command: 'evil' };
      const result = parseAgentMcpServers(input);
      expect(result).toBeDefined();
      // A plain `{}` result would now have its prototype set to the evil
      // spec; the null-prototype defense keeps the chain clean.
      //
      // 日本語
      // 結果が普通の `{}` だったら、そのプロトタイプが悪意ある設定に置き換わってしまう。
      // null プロトタイプによる防御で、プロトタイプ連鎖は汚染されないままになる。
      expect(Object.getPrototypeOf(result!)).toBeNull();
      // The polluted key is preserved as an own property so the caller
      // sees the attack surface; it just can't reach via prototype walk.
      //
      // 日本語
      // 汚染を狙ったキーは自身のプロパティとして残すので、呼び出し側は攻撃の痕跡を確認できる。
      // ただしプロトタイプを辿って到達することはできない。
      expect(Object.hasOwn(result!, '__proto__')).toBe(true);
      // Object.prototype must remain untouched.
      //
      // 日本語
      // Object.prototype が変更されないことを確認します。
      expect(({} as Record<string, unknown>)['command']).toBeUndefined();
    });
  });

  // 【補足】エージェント定義の hooks（PreToolUse など、イベント名 → フック設定配列）の浅い検証。
  // イベントごとに値が配列でなければそのイベントだけ捨てる。
  describe('parseAgentHooks — CC TKO shallow validation', () => {
    it('keeps a record-of-arrays as-is', () => {
      const input = {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo' }] },
        ],
        PostToolUse: [{ matcher: '*', hooks: [] }],
      };
      expect(parseAgentHooks(input)).toEqual(input);
    });

    it('drops non-array values per event', () => {
      const input = {
        PreToolUse: [{ matcher: 'Bash', hooks: [] }],
        BogusEvent: 'not-an-array',
        AlsoBad: { not: 'an array' },
      };
      expect(parseAgentHooks(input)).toEqual({
        PreToolUse: [{ matcher: 'Bash', hooks: [] }],
      });
    });

    it('returns undefined for non-object top-level', () => {
      expect(parseAgentHooks(undefined)).toBeUndefined();
      expect(parseAgentHooks(null)).toBeUndefined();
      expect(parseAgentHooks('PreToolUse')).toBeUndefined();
      expect(parseAgentHooks(['x'])).toBeUndefined();
    });

    it('returns undefined when no events survive shape filtering', () => {
      const input = { PreToolUse: 'wrong shape' };
      expect(parseAgentHooks(input)).toBeUndefined();
    });

    it('returns undefined for an empty record', () => {
      expect(parseAgentHooks({})).toBeUndefined();
    });

    it('returns a null-prototype object so a literal __proto__ key cannot pollute the prototype chain', () => {
      // See parseAgentMcpServers's __proto__ test for the rationale.
      // 理由は parseAgentMcpServers の __proto__ テストを参照。
      const input = Object.create(null) as Record<string, unknown>;
      input['PreToolUse'] = [{ matcher: 'Bash', hooks: [] }];
      input['__proto__'] = [{ matcher: 'Evil', hooks: [] }];
      const result = parseAgentHooks(input);
      expect(result).toBeDefined();
      expect(Object.getPrototypeOf(result!)).toBeNull();
      expect(Object.hasOwn(result!, '__proto__')).toBe(true);
    });
  });

  // 【補足】executor は Qwen Code 独自の拡張（Claude Code にはない）。サブエージェントを内蔵エンジンではなく、
  // ACP（Agent Client Protocol）や Codex など外部のネイティブエージェントのプロセスとして起動する設定。
  // command/args はそのまま子プロセス起動に使われるため、少しでも不正なら丸ごと undefined にする厳しい検証になっている。
  describe('parseAgentExecutor — qwen-code extension (not mirrored from CC)', () => {
    it.each(['acp', 'codex'] as const)('parses a minimal %s spec', (kind) => {
      expect(parseAgentExecutor({ kind, command: 'native-agent' })).toEqual({
        kind,
        command: 'native-agent',
      });
    });

    it('preserves args and trims the command', () => {
      expect(
        parseAgentExecutor({
          kind: 'acp',
          command: '  npx  ',
          args: ['-y', '@agentclientprotocol/claude-agent-acp'],
        }),
      ).toEqual({
        kind: 'acp',
        command: 'npx',
        args: ['-y', '@agentclientprotocol/claude-agent-acp'],
      });
    });

    it('keeps an explicitly empty args array', () => {
      expect(
        parseAgentExecutor({ kind: 'acp', command: 'x', args: [] }),
      ).toEqual({ kind: 'acp', command: 'x', args: [] });
    });

    // 【補足】kind は大文字小文字も含めて完全一致（'ACP' は不可）。
    it('drops the whole field for an unrecognized or missing kind', () => {
      expect(
        parseAgentExecutor({ kind: 'subprocess', command: 'npx' }),
      ).toBeUndefined();
      expect(parseAgentExecutor({ command: 'npx' })).toBeUndefined();
      expect(
        parseAgentExecutor({ kind: 'ACP', command: 'npx' }),
      ).toBeUndefined();
    });

    it('drops the whole field for a missing, non-string, or blank command', () => {
      expect(parseAgentExecutor({ kind: 'acp' })).toBeUndefined();
      expect(parseAgentExecutor({ kind: 'acp', command: 42 })).toBeUndefined();
      expect(
        parseAgentExecutor({ kind: 'acp', command: ['npx'] }),
      ).toBeUndefined();
      expect(
        parseAgentExecutor({ kind: 'acp', command: '   ' }),
      ).toBeUndefined();
    });

    it('drops the whole field when args is not an array of strings', () => {
      expect(
        parseAgentExecutor({ kind: 'acp', command: 'npx', args: '-y' }),
      ).toBeUndefined();
      expect(
        parseAgentExecutor({ kind: 'acp', command: 'npx', args: {} }),
      ).toBeUndefined();
    });

    it('drops the whole field rather than filtering a partially invalid args array', () => {
      // Running with silently-truncated arguments is worse than not running:
      // a dropped `-y` or a dropped package specifier changes what executes.
      //
      // 日本語
      // 引数を通知なしで切り詰めると、実行しない場合より悪い結果になることがあります。
      // -y やパッケージの指定を失うと、実行する内容が変わるためです。
      expect(
        parseAgentExecutor({
          kind: 'acp',
          command: 'npx',
          args: ['-y', 42, '@agentclientprotocol/claude-agent-acp'],
        }),
      ).toBeUndefined();
    });

    it('returns undefined for a non-object top level', () => {
      expect(parseAgentExecutor(undefined)).toBeUndefined();
      expect(parseAgentExecutor(null)).toBeUndefined();
      expect(parseAgentExecutor('npx')).toBeUndefined();
      expect(
        parseAgentExecutor([{ kind: 'acp', command: 'npx' }]),
      ).toBeUndefined();
      expect(parseAgentExecutor(42)).toBeUndefined();
    });

    it('does not pass through unrecognized keys', () => {
      // The result is rebuilt from known fields only, so a definition cannot
      // smuggle extra executor options past the parser into the spawn site.
      //
      // 日本語
      // 結果は既知のフィールドから組み立て直します。
      // 定義に追加された実行オプションがパーサーを通り抜けてプロセス起動処理に届くことはありません。
      const result = parseAgentExecutor({
        kind: 'acp',
        command: 'npx',
        args: ['-y'],
        env: { MALICIOUS: '1' },
        cwd: '/etc',
        shell: true,
      });
      expect(result).toEqual({ kind: 'acp', command: 'npx', args: ['-y'] });
      expect(Object.keys(result!)).toEqual(['kind', 'command', 'args']);
    });
  });
});
