/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CommandService がコマンド名の衝突を解決（改名）したときに発行する
// SlashCommandConflicts イベントを購読し、「/foo は /plugin.foo に改名された」といった情報メッセージを利用者に表示する。
// 主な呼び出し元: src/qwen.tsx の main()（起動時に new して start()、終了時の後片付けで stop()）。
// イベントの発行元: CommandService.ts の emitConflictEvents()（coreEvents.emitSlashCommandConflicts）。
// coreEvents は core パッケージのプロセス全体で共有されるイベントバス（Node.js の EventEmitter 系）。
import {
  coreEvents,
  CoreEvent,
  type SlashCommandConflictsPayload,
  type SlashCommandConflict,
} from '@qwen-code/core';
import { CommandKind } from '../ui/commands/types.js';

/**
 * Handles slash command conflict events and provides user feedback.
 *
 * This handler batches multiple conflict events into a single notification
 * block per command name to avoid UI clutter during startup or incremental loading.
 */
// スラッシュコマンドの名前の衝突を処理し、利用者に通知する。
// 起動中や追加読み込みの際に表示が散らからないよう、
// 同じコマンド名の複数の衝突を 1 つの通知にまとめる。
export class SlashCommandConflictHandler {
  // 【補足】notifiedConflicts: 通知済みの衝突キー（同じ衝突を 2 度通知しないため。プロセス終了まで保持）
  // pendingConflicts: 次の flush で通知する衝突、flushTimeout: デバウンス用タイマー
  // `ReturnType<typeof setTimeout>` は Node とブラウザーで型が異なる setTimeout の戻り値型を環境に合わせて取る書き方。
  private notifiedConflicts = new Set<string>();
  private pendingConflicts: SlashCommandConflict[] = [];
  private flushTimeout: ReturnType<typeof setTimeout> | null = null;

  // 【補足】bind(this) で this を固定した関数に差し替える。メソッドをコールバックとして渡すと
  // JavaScript では this が失われるため（Java のメソッド参照とは異なる挙動）。同じ関数参照を on/off に渡す必要もある。
  constructor() {
    this.handleConflicts = this.handleConflicts.bind(this);
  }

  start() {
    coreEvents.on(CoreEvent.SlashCommandConflicts, this.handleConflicts);
  }

  stop() {
    coreEvents.off(CoreEvent.SlashCommandConflicts, this.handleConflicts);
    if (this.flushTimeout) {
      clearTimeout(this.flushTimeout);
      this.flushTimeout = null;
    }
  }

  private handleConflicts(payload: SlashCommandConflictsPayload) {
    const newConflicts = payload.conflicts.filter((c) => {
      // Use a unique key to prevent duplicate notifications for the same conflict
      // 同じ衝突を二重に通知しないよう、一意のキーを使う。
      const sourceId = c.loserPluginName || c.loserMcpServerName || c.loserKind;
      const key = `${c.name}:${sourceId}:${c.renamedTo}`;
      if (this.notifiedConflicts.has(key)) {
        return false;
      }
      this.notifiedConflicts.add(key);
      return true;
    });

    if (newConflicts.length > 0) {
      this.pendingConflicts.push(...newConflicts);
      this.scheduleFlush();
    }
  }

  private scheduleFlush() {
    if (this.flushTimeout) {
      clearTimeout(this.flushTimeout);
    }
    // Use a trailing debounce to capture staggered reloads during startup
    // 起動中に時間差で起きる再読み込みをまとめるため、最後のイベントから少し待って通知する。
    // 【補足】デバウンス（debounce）: イベントが来るたびにタイマーを張り直し、500ms 間イベントが途絶えたら flush() する。
    this.flushTimeout = setTimeout(() => this.flush(), 500);
  }

  // 【補足】溜まった衝突を元のコマンド名ごとにまとめ、1 件なら勝者（改名の原因）も含む詳しい文、
  // 複数件なら箇条書きの一覧として通知する。omitFromTranscript: true で会話記録には残さない。
  private flush() {
    this.flushTimeout = null;
    const conflicts = [...this.pendingConflicts];
    this.pendingConflicts = [];

    if (conflicts.length === 0) {
      return;
    }

    // Group conflicts by their original command name
    // 衝突したコマンドを元の名前ごとにまとめる。
    const grouped = new Map<string, SlashCommandConflict[]>();
    for (const c of conflicts) {
      const list = grouped.get(c.name) ?? [];
      list.push(c);
      grouped.set(c.name, list);
    }

    for (const [name, commandConflicts] of grouped) {
      if (commandConflicts.length > 1) {
        this.emitGroupedFeedback(name, commandConflicts);
      } else {
        this.emitSingleFeedback(commandConflicts[0]);
      }
    }
  }

  /**
   * Emits a grouped notification for multiple conflicts sharing the same name.
   */
  // 同名の複数の衝突について、まとめて通知する。
  private emitGroupedFeedback(
    name: string,
    conflicts: SlashCommandConflict[],
  ): void {
    const messages = conflicts
      .map((c) => {
        const source = this.getSourceDescription(
          c.loserPluginName,
          c.loserKind,
          c.loserMcpServerName,
        );
        return `- ${this.capitalize(source)} '/${c.name}' was renamed to '/${c.renamedTo}'`;
      })
      .join('\n');

    coreEvents.emitFeedback(
      'info',
      `Conflicts detected for command '/${name}':\n${messages}`,
      undefined,
      { omitFromTranscript: true },
    );
  }

  /**
   * Emits a descriptive notification for a single command conflict.
   */
  // 単一のコマンド名の衝突について、理由を説明する通知を出す。
  private emitSingleFeedback(c: SlashCommandConflict): void {
    const loserSource = this.getSourceDescription(
      c.loserPluginName,
      c.loserKind,
      c.loserMcpServerName,
    );
    const winnerSource = this.getSourceDescription(
      c.winnerPluginName,
      c.winnerKind,
      c.winnerMcpServerName,
    );

    coreEvents.emitFeedback(
      'info',
      `${this.capitalize(loserSource)} '/${c.name}' was renamed to '/${c.renamedTo}' because it conflicts with ${winnerSource}.`,
      undefined,
      { omitFromTranscript: true },
    );
  }

  private capitalize(s: string): string {
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  /**
   * Returns a human-readable description of a command's source.
   */
  // コマンドの読み込み元を利用者向けの説明にして返す。
  private getSourceDescription(
    pluginName?: string,
    kind?: string,
    mcpServerName?: string,
  ): string {
    switch (kind) {
      case CommandKind.SKILL:
        return pluginName ? `plugin '${pluginName}' skill` : 'skill command';
      case CommandKind.PLUGIN:
        return pluginName ? `plugin '${pluginName}' command` : 'plugin command';
      case CommandKind.MCP_PROMPT:
        return mcpServerName
          ? `MCP server '${mcpServerName}' command`
          : 'MCP server command';
      case CommandKind.DYNAMIC:
        return 'dynamic command';
      case CommandKind.WORKFLOW:
        return 'workflow command';
      case CommandKind.BUILT_IN:
        return 'built-in command';
      default:
        return 'existing command';
    }
  }
}
