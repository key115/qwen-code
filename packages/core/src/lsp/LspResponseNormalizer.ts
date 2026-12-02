/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * LSP Response Normalizer
 *
 * Converts raw LSP protocol responses to normalized internal types.
 * Handles various response formats from different language servers.
 *
 * 日本語
 * LSP 応答の正規化処理です。加工前の LSP の応答を正規化した内部型へ変換します。言語サーバーによって異なる複数の応答形式を扱います。
 */

import type {
  LspCallHierarchyIncomingCall,
  LspCallHierarchyItem,
  LspCallHierarchyOutgoingCall,
  LspCodeAction,
  LspCodeActionKind,
  LspDiagnostic,
  LspDiagnosticSeverity,
  LspFileDiagnostics,
  LspHoverResult,
  LspLocation,
  LspRange,
  LspReference,
  LspSymbolInformation,
  LspTextEdit,
  LspWorkspaceEdit,
} from './types.js';
import {
  CODE_ACTION_KIND_LABELS,
  DIAGNOSTIC_SEVERITY_LABELS,
  SYMBOL_KIND_LABELS,
} from './constants.js';

/**
 * Normalizes LSP protocol responses to internal types.
 *
 * 日本語
 * LSP プロトコルの応答を内部型へ正規化します。
 */
export class LspResponseNormalizer {
  // ============================================================================
  // Diagnostic Normalization
  // ============================================================================
  //
  // 日本語
  // 診断情報の正規化

  /**
   * Normalize diagnostic result from LSP response
   *
   * 日本語
   * LSP 応答の診断結果を正規化します。
   */
  normalizeDiagnostic(item: unknown, serverName: string): LspDiagnostic | null {
    if (!item || typeof item !== 'object') {
      return null;
    }

    const itemObj = item as Record<string, unknown>;
    const range = this.normalizeRange(itemObj['range']);
    if (!range) {
      return null;
    }

    // An empty-string message is a valid diagnostic; only a missing or
    // non-string message makes the item unusable.
    //
    // 日本語
    // メッセージが空文字列でも有効な診断情報です。
    // メッセージがないか文字列でない場合にだけ、その項目を使用できません。
    const message = itemObj['message'];
    if (typeof message !== 'string') {
      return null;
    }

    const severityNum =
      typeof itemObj['severity'] === 'number'
        ? (itemObj['severity'] as number)
        : undefined;
    const severity = severityNum
      ? DIAGNOSTIC_SEVERITY_LABELS[severityNum]
      : undefined;

    const code = itemObj['code'];
    const codeValue =
      typeof code === 'string' || typeof code === 'number' ? code : undefined;

    const source =
      typeof itemObj['source'] === 'string'
        ? (itemObj['source'] as string)
        : undefined;

    const tags = this.normalizeDiagnosticTags(itemObj['tags']);
    const relatedInfo = this.normalizeDiagnosticRelatedInfo(
      itemObj['relatedInformation'],
    );

    return {
      range,
      severity,
      code: codeValue,
      source,
      message,
      tags: tags.length > 0 ? tags : undefined,
      relatedInformation: relatedInfo.length > 0 ? relatedInfo : undefined,
      serverName,
    };
  }

  /**
   * Convert diagnostic back to LSP format for requests
   *
   * 日本語
   * リクエスト用に診断情報を LSP の形式に戻します。
   */
  denormalizeDiagnostic(diagnostic: LspDiagnostic): Record<string, unknown> {
    const severityMap: Record<LspDiagnosticSeverity, number> = {
      error: 1,
      warning: 2,
      information: 3,
      hint: 4,
    };

    return {
      range: diagnostic.range,
      message: diagnostic.message,
      severity: diagnostic.severity
        ? severityMap[diagnostic.severity]
        : undefined,
      code: diagnostic.code,
      source: diagnostic.source,
    };
  }

  /**
   * Normalize diagnostic tags
   *
   * 日本語
   * 診断情報のタグを正規化します。
   */
  normalizeDiagnosticTags(tags: unknown): Array<'unnecessary' | 'deprecated'> {
    if (!Array.isArray(tags)) {
      return [];
    }

    const result: Array<'unnecessary' | 'deprecated'> = [];
    for (const tag of tags) {
      if (tag === 1) {
        result.push('unnecessary');
      } else if (tag === 2) {
        result.push('deprecated');
      }
    }
    return result;
  }

  /**
   * Normalize diagnostic related information
   *
   * 日本語
   * 診断に関連する情報を正規化します。
   */
  normalizeDiagnosticRelatedInfo(
    info: unknown,
  ): Array<{ location: LspLocation; message: string }> {
    if (!Array.isArray(info)) {
      return [];
    }

    const result: Array<{ location: LspLocation; message: string }> = [];
    for (const item of info) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const itemObj = item as Record<string, unknown>;
      const location = itemObj['location'];
      if (!location || typeof location !== 'object') {
        continue;
      }
      const locObj = location as Record<string, unknown>;
      const uri = locObj['uri'];
      const range = this.normalizeRange(locObj['range']);
      const message = itemObj['message'];

      if (typeof uri === 'string' && range && typeof message === 'string') {
        result.push({
          location: { uri, range },
          message,
        });
      }
    }
    return result;
  }

  /**
   * Normalize file diagnostics result
   *
   * 日本語
   * ファイルの診断結果を正規化します。
   */
  normalizeFileDiagnostics(
    item: unknown,
    serverName: string,
  ): LspFileDiagnostics | null {
    if (!item || typeof item !== 'object') {
      return null;
    }

    const itemObj = item as Record<string, unknown>;
    const uri =
      typeof itemObj['uri'] === 'string' ? (itemObj['uri'] as string) : '';
    if (!uri) {
      return null;
    }

    const items = itemObj['items'];
    if (!Array.isArray(items)) {
      return null;
    }

    const diagnostics: LspDiagnostic[] = [];
    for (const diagItem of items) {
      const normalized = this.normalizeDiagnostic(diagItem, serverName);
      if (normalized) {
        diagnostics.push(normalized);
      }
    }

    return {
      uri,
      diagnostics,
      serverName,
    };
  }

  // ============================================================================
  // Code Action Normalization
  // ============================================================================
  //
  // 日本語
  // コードアクションの正規化

  /**
   * Normalize code action result
   *
   * 日本語
   * コードアクションの結果を正規化します。
   */
  normalizeCodeAction(item: unknown, serverName: string): LspCodeAction | null {
    if (!item || typeof item !== 'object') {
      return null;
    }

    const itemObj = item as Record<string, unknown>;

    // Check if this is a Command instead of CodeAction
    //
    // 日本語
    // CodeAction ではなく Command かどうかを確認します。
    if (
      itemObj['command'] &&
      typeof itemObj['title'] === 'string' &&
      !itemObj['kind']
    ) {
      // This is a raw Command, wrap it
      //
      // 日本語
      // 加工前の Command なので、形式を包み直します。
      return {
        title: itemObj['title'] as string,
        command: {
          title: itemObj['title'] as string,
          command: (itemObj['command'] as string) ?? '',
          arguments: itemObj['arguments'] as unknown[] | undefined,
        },
        serverName,
      };
    }

    const title =
      typeof itemObj['title'] === 'string' ? (itemObj['title'] as string) : '';
    if (!title) {
      return null;
    }

    const kind =
      typeof itemObj['kind'] === 'string'
        ? (CODE_ACTION_KIND_LABELS[itemObj['kind'] as string] ??
          (itemObj['kind'] as LspCodeActionKind))
        : undefined;

    const isPreferred =
      typeof itemObj['isPreferred'] === 'boolean'
        ? (itemObj['isPreferred'] as boolean)
        : undefined;

    const edit = this.normalizeWorkspaceEdit(itemObj['edit']);
    const command = this.normalizeCommand(itemObj['command']);

    const diagnostics: LspDiagnostic[] = [];
    if (Array.isArray(itemObj['diagnostics'])) {
      for (const diag of itemObj['diagnostics']) {
        const normalized = this.normalizeDiagnostic(diag, serverName);
        if (normalized) {
          diagnostics.push(normalized);
        }
      }
    }

    return {
      title,
      kind,
      diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
      isPreferred,
      edit: edit ?? undefined,
      command: command ?? undefined,
      data: itemObj['data'],
      serverName,
    };
  }

  // ============================================================================
  // Workspace Edit Normalization
  // ============================================================================
  //
  // 日本語
  // ワークスペース編集の正規化

  /**
   * Normalize workspace edit
   *
   * 日本語
   * ワークスペース編集を正規化します。
   */
  normalizeWorkspaceEdit(edit: unknown): LspWorkspaceEdit | null {
    if (!edit || typeof edit !== 'object') {
      return null;
    }

    const editObj = edit as Record<string, unknown>;
    const result: LspWorkspaceEdit = {};

    // Handle changes (map of URI to TextEdit[])
    //
    // 日本語
    // URI と TextEdit[] を対応付ける changes を処理します。
    if (editObj['changes'] && typeof editObj['changes'] === 'object') {
      const changes = editObj['changes'] as Record<string, unknown>;
      result.changes = {};
      for (const [uri, edits] of Object.entries(changes)) {
        if (Array.isArray(edits)) {
          const normalizedEdits: LspTextEdit[] = [];
          for (const e of edits) {
            const normalized = this.normalizeTextEdit(e);
            if (normalized) {
              normalizedEdits.push(normalized);
            }
          }
          if (normalizedEdits.length > 0) {
            result.changes[uri] = normalizedEdits;
          }
        }
      }
    }

    // Handle documentChanges
    //
    // 日本語
    // documentChanges を処理します。
    if (Array.isArray(editObj['documentChanges'])) {
      result.documentChanges = [];
      for (const docChange of editObj['documentChanges']) {
        const normalized = this.normalizeTextDocumentEdit(docChange);
        if (normalized) {
          result.documentChanges.push(normalized);
        }
      }
    }

    if (
      (!result.changes || Object.keys(result.changes).length === 0) &&
      (!result.documentChanges || result.documentChanges.length === 0)
    ) {
      return null;
    }

    return result;
  }

  /**
   * Normalize text edit
   *
   * 日本語
   * テキストの編集を正規化します。
   */
  normalizeTextEdit(edit: unknown): LspTextEdit | null {
    if (!edit || typeof edit !== 'object') {
      return null;
    }

    const editObj = edit as Record<string, unknown>;
    const range = this.normalizeRange(editObj['range']);
    if (!range) {
      return null;
    }

    const newText =
      typeof editObj['newText'] === 'string'
        ? (editObj['newText'] as string)
        : '';

    return { range, newText };
  }

  /**
   * Normalize text document edit
   *
   * 日本語
   * テキスト文書への編集を正規化します。
   */
  normalizeTextDocumentEdit(docEdit: unknown): {
    textDocument: { uri: string; version?: number | null };
    edits: LspTextEdit[];
  } | null {
    if (!docEdit || typeof docEdit !== 'object') {
      return null;
    }

    const docEditObj = docEdit as Record<string, unknown>;
    const textDocument = docEditObj['textDocument'];
    if (!textDocument || typeof textDocument !== 'object') {
      return null;
    }

    const textDocObj = textDocument as Record<string, unknown>;
    const uri =
      typeof textDocObj['uri'] === 'string'
        ? (textDocObj['uri'] as string)
        : '';
    if (!uri) {
      return null;
    }

    const version =
      typeof textDocObj['version'] === 'number'
        ? (textDocObj['version'] as number)
        : null;

    const edits = docEditObj['edits'];
    if (!Array.isArray(edits)) {
      return null;
    }

    const normalizedEdits: LspTextEdit[] = [];
    for (const e of edits) {
      const normalized = this.normalizeTextEdit(e);
      if (normalized) {
        normalizedEdits.push(normalized);
      }
    }

    if (normalizedEdits.length === 0) {
      return null;
    }

    return {
      textDocument: { uri, version },
      edits: normalizedEdits,
    };
  }

  /**
   * Normalize command
   *
   * 日本語
   * コマンドを正規化します。
   */
  normalizeCommand(
    cmd: unknown,
  ): { title: string; command: string; arguments?: unknown[] } | null {
    if (!cmd || typeof cmd !== 'object') {
      return null;
    }

    const cmdObj = cmd as Record<string, unknown>;
    const title =
      typeof cmdObj['title'] === 'string' ? (cmdObj['title'] as string) : '';
    const command =
      typeof cmdObj['command'] === 'string'
        ? (cmdObj['command'] as string)
        : '';

    if (!command) {
      return null;
    }

    const args = Array.isArray(cmdObj['arguments'])
      ? (cmdObj['arguments'] as unknown[])
      : undefined;

    return { title, command, arguments: args };
  }

  // ============================================================================
  // Location and Symbol Normalization
  // ============================================================================
  //
  // 日本語
  // 位置とシンボルの正規化

  /**
   * Normalize location result (definitions, references, implementations)
   *
   * 日本語
   * 定義、参照、実装などの位置の結果を正規化します。
   */
  normalizeLocationResult(
    item: unknown,
    serverName: string,
  ): LspReference | null {
    if (!item || typeof item !== 'object') {
      return null;
    }

    const itemObj = item as Record<string, unknown>;
    const uri = (itemObj['uri'] ??
      itemObj['targetUri'] ??
      (itemObj['target'] as Record<string, unknown>)?.['uri']) as
      | string
      | undefined;

    const range = (itemObj['range'] ??
      itemObj['targetSelectionRange'] ??
      itemObj['targetRange'] ??
      (itemObj['target'] as Record<string, unknown>)?.['range']) as
      | { start?: unknown; end?: unknown }
      | undefined;

    if (!uri || !range?.start || !range?.end) {
      return null;
    }

    const start = range.start as { line?: number; character?: number };
    const end = range.end as { line?: number; character?: number };

    return {
      uri,
      range: {
        start: {
          line: Number(start?.line ?? 0),
          character: Number(start?.character ?? 0),
        },
        end: {
          line: Number(end?.line ?? 0),
          character: Number(end?.character ?? 0),
        },
      },
      serverName,
    };
  }

  /**
   * Normalize symbol result (workspace symbols, document symbols)
   *
   * 日本語
   * ワークスペースや文書のシンボルの結果を正規化します。
   */
  normalizeSymbolResult(
    item: unknown,
    serverName: string,
  ): LspSymbolInformation | null {
    if (!item || typeof item !== 'object') {
      return null;
    }

    const itemObj = item as Record<string, unknown>;
    const location = itemObj['location'] ?? itemObj['target'] ?? item;
    if (!location || typeof location !== 'object') {
      return null;
    }

    const locationObj = location as Record<string, unknown>;
    const range = (locationObj['range'] ??
      locationObj['targetRange'] ??
      itemObj['range'] ??
      undefined) as { start?: unknown; end?: unknown } | undefined;

    // Only require uri; range is optional per LSP 3.17 WorkspaceSymbol spec
    // where location may be { uri } without a range.
    //
    // 日本語
    // 必須にするのは uri だけです。LSP 3.17 の WorkspaceSymbol の仕様では range は任意で、
    // location は範囲のない { uri } の場合があります。
    if (!locationObj['uri']) {
      return null;
    }

    // LSP 3.17 WorkspaceSymbol format may have location with only uri (no range).
    // Servers like jdtls use this format, requiring a workspaceSymbol/resolve call
    // for the full range. Default to file start when range is absent.
    //
    // 日本語
    // LSP 3.17 の WorkspaceSymbol は、location に range がなく、uri だけの場合があります。
    // jdtls などはこの形式を使い、完全な範囲を得るには workspaceSymbol/resolve を呼ぶ必要があります。
    // range がない場合は、ファイルの先頭を既定位置にします。
    const start = (range?.start as
      | { line?: number; character?: number }
      | undefined) ?? { line: 0, character: 0 };
    const end = (range?.end as
      | { line?: number; character?: number }
      | undefined) ?? { line: 0, character: 0 };

    return {
      name: (itemObj['name'] ?? itemObj['label'] ?? 'symbol') as string,
      kind: this.normalizeSymbolKind(itemObj['kind']),
      containerName: (itemObj['containerName'] ?? itemObj['container']) as
        | string
        | undefined,
      location: {
        uri: locationObj['uri'] as string,
        range: {
          start: {
            line: Number(start?.line ?? 0),
            character: Number(start?.character ?? 0),
          },
          end: {
            line: Number(end?.line ?? 0),
            character: Number(end?.character ?? 0),
          },
        },
      },
      serverName,
    };
  }

  // ============================================================================
  // Range Normalization
  // ============================================================================
  //
  // 日本語
  // 範囲の正規化

  /**
   * Normalize a single range
   *
   * 日本語
   * 単独の範囲を正規化します。
   */
  normalizeRange(range: unknown): LspRange | null {
    if (!range || typeof range !== 'object') {
      return null;
    }

    const rangeObj = range as Record<string, unknown>;
    const start = rangeObj['start'];
    const end = rangeObj['end'];

    if (
      !start ||
      typeof start !== 'object' ||
      !end ||
      typeof end !== 'object'
    ) {
      return null;
    }

    const startObj = start as Record<string, unknown>;
    const endObj = end as Record<string, unknown>;

    return {
      start: {
        line: Number(startObj['line'] ?? 0),
        character: Number(startObj['character'] ?? 0),
      },
      end: {
        line: Number(endObj['line'] ?? 0),
        character: Number(endObj['character'] ?? 0),
      },
    };
  }

  /**
   * Normalize an array of ranges
   *
   * 日本語
   * 範囲の配列を正規化します。
   */
  normalizeRanges(ranges: unknown): LspRange[] {
    if (!Array.isArray(ranges)) {
      return [];
    }

    const results: LspRange[] = [];
    for (const range of ranges) {
      const normalized = this.normalizeRange(range);
      if (normalized) {
        results.push(normalized);
      }
    }

    return results;
  }

  /**
   * Normalize symbol kind from number to string label
   *
   * 日本語
   * シンボルの種類を、数値から文字列のラベルに正規化します。
   */
  normalizeSymbolKind(kind: unknown): string | undefined {
    if (typeof kind === 'number') {
      return SYMBOL_KIND_LABELS[kind] ?? String(kind);
    }
    if (typeof kind === 'string') {
      const trimmed = kind.trim();
      if (trimmed === '') {
        return undefined;
      }
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric) && SYMBOL_KIND_LABELS[numeric]) {
        return SYMBOL_KIND_LABELS[numeric];
      }
      return trimmed;
    }
    return undefined;
  }

  // ============================================================================
  // Hover Normalization
  // ============================================================================
  //
  // 日本語
  // ホバー情報の正規化

  /**
   * Normalize hover contents to string
   *
   * 日本語
   * ホバーの内容を文字列に正規化します。
   */
  normalizeHoverContents(contents: unknown): string {
    if (!contents) {
      return '';
    }
    if (typeof contents === 'string') {
      return contents;
    }
    if (Array.isArray(contents)) {
      const parts = contents
        .map((item) => this.normalizeHoverContents(item))
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      return parts.join('\n');
    }
    if (typeof contents === 'object') {
      const contentsObj = contents as Record<string, unknown>;
      const value = contentsObj['value'];
      if (typeof value === 'string') {
        const language = contentsObj['language'];
        if (typeof language === 'string' && language.trim() !== '') {
          return `\`\`\`${language}\n${value}\n\`\`\``;
        }
        return value;
      }
    }
    return '';
  }

  /**
   * Normalize hover result
   *
   * 日本語
   * ホバーの結果を正規化します。
   */
  normalizeHoverResult(
    response: unknown,
    serverName: string,
  ): LspHoverResult | null {
    if (!response) {
      return null;
    }
    if (typeof response !== 'object') {
      const contents = this.normalizeHoverContents(response);
      if (!contents.trim()) {
        return null;
      }
      return {
        contents,
        serverName,
      };
    }

    const responseObj = response as Record<string, unknown>;
    const contents = this.normalizeHoverContents(responseObj['contents']);
    if (!contents.trim()) {
      return null;
    }

    const range = this.normalizeRange(responseObj['range']);
    return {
      contents,
      range: range ?? undefined,
      serverName,
    };
  }

  // ============================================================================
  // Call Hierarchy Normalization
  // ============================================================================
  //
  // 日本語
  // 呼び出し階層の正規化

  /**
   * Normalize call hierarchy item
   *
   * 日本語
   * 呼び出し階層の項目を正規化します。
   */
  normalizeCallHierarchyItem(
    item: unknown,
    serverName: string,
  ): LspCallHierarchyItem | null {
    if (!item || typeof item !== 'object') {
      return null;
    }

    const itemObj = item as Record<string, unknown>;
    const nameValue = itemObj['name'] ?? itemObj['label'] ?? 'symbol';
    const name =
      typeof nameValue === 'string' ? nameValue : String(nameValue ?? '');
    const uri = itemObj['uri'];

    if (!name || typeof uri !== 'string') {
      return null;
    }

    const range = this.normalizeRange(itemObj['range']);
    const selectionRange =
      this.normalizeRange(itemObj['selectionRange']) ?? range;

    if (!range || !selectionRange) {
      return null;
    }

    const serverOverride =
      typeof itemObj['serverName'] === 'string'
        ? (itemObj['serverName'] as string)
        : undefined;

    // Preserve raw numeric kind for server communication
    //
    // 日本語
    // サーバーとの通信に使うため、種類を表す元の数値を保持します。
    let rawKind: number | undefined;
    if (typeof itemObj['rawKind'] === 'number') {
      rawKind = itemObj['rawKind'];
    } else if (typeof itemObj['kind'] === 'number') {
      rawKind = itemObj['kind'];
    } else if (typeof itemObj['kind'] === 'string') {
      const parsed = Number(itemObj['kind']);
      if (Number.isFinite(parsed)) {
        rawKind = parsed;
      }
    }

    return {
      name,
      kind: this.normalizeSymbolKind(itemObj['kind']),
      rawKind,
      detail:
        typeof itemObj['detail'] === 'string'
          ? (itemObj['detail'] as string)
          : undefined,
      uri,
      range,
      selectionRange,
      data: itemObj['data'],
      serverName: serverOverride ?? serverName,
    };
  }

  /**
   * Normalize incoming call
   *
   * 日本語
   * 呼び出し元の情報を正規化します。
   */
  normalizeIncomingCall(
    item: unknown,
    serverName: string,
  ): LspCallHierarchyIncomingCall | null {
    if (!item || typeof item !== 'object') {
      return null;
    }
    const itemObj = item as Record<string, unknown>;
    const from = this.normalizeCallHierarchyItem(itemObj['from'], serverName);
    if (!from) {
      return null;
    }
    return {
      from,
      fromRanges: this.normalizeRanges(itemObj['fromRanges']),
    };
  }

  /**
   * Normalize outgoing call
   *
   * 日本語
   * 呼び出し先の情報を正規化します。
   */
  normalizeOutgoingCall(
    item: unknown,
    serverName: string,
  ): LspCallHierarchyOutgoingCall | null {
    if (!item || typeof item !== 'object') {
      return null;
    }
    const itemObj = item as Record<string, unknown>;
    const to = this.normalizeCallHierarchyItem(itemObj['to'], serverName);
    if (!to) {
      return null;
    }
    return {
      to,
      fromRanges: this.normalizeRanges(itemObj['fromRanges']),
    };
  }

  /**
   * Convert call hierarchy item back to LSP params format
   *
   * 日本語
   * 呼び出し階層の項目を LSP のパラメーター形式に戻します。
   */
  toCallHierarchyItemParams(
    item: LspCallHierarchyItem,
  ): Record<string, unknown> {
    // Use rawKind (numeric) for server communication
    //
    // 日本語
    // サーバーとの通信には、数値の rawKind を使います。
    let numericKind: number | undefined = item.rawKind;
    if (numericKind === undefined && item.kind !== undefined) {
      const parsed = Number(item.kind);
      if (Number.isFinite(parsed)) {
        numericKind = parsed;
      }
    }

    return {
      name: item.name,
      kind: numericKind,
      detail: item.detail,
      uri: item.uri,
      range: item.range,
      selectionRange: item.selectionRange,
      data: item.data,
    };
  }

  // ============================================================================
  // Document Symbol Helpers
  // ============================================================================
  //
  // 日本語
  // 文書シンボルの補助処理

  /**
   * Check if item is a DocumentSymbol (has range and selectionRange)
   *
   * 日本語
   * range と selectionRange を持つ DocumentSymbol か確認します。
   */
  isDocumentSymbol(item: Record<string, unknown>): boolean {
    const range = item['range'];
    const selectionRange = item['selectionRange'];
    return (
      typeof range === 'object' &&
      range !== null &&
      typeof selectionRange === 'object' &&
      selectionRange !== null
    );
  }

  /**
   * Recursively collect document symbols from a tree structure
   *
   * 日本語
   * ツリー構造から文書シンボルを再帰的に集めます。
   */
  collectDocumentSymbol(
    item: Record<string, unknown>,
    uri: string,
    serverName: string,
    results: LspSymbolInformation[],
    limit: number,
    containerName?: string,
  ): void {
    if (results.length >= limit) {
      return;
    }

    const nameValue = item['name'] ?? item['label'] ?? 'symbol';
    const name = typeof nameValue === 'string' ? nameValue : String(nameValue);
    const selectionRange =
      this.normalizeRange(item['selectionRange']) ??
      this.normalizeRange(item['range']);

    if (!selectionRange) {
      return;
    }

    results.push({
      name,
      kind: this.normalizeSymbolKind(item['kind']),
      containerName,
      location: {
        uri,
        range: selectionRange,
      },
      serverName,
    });

    if (results.length >= limit) {
      return;
    }

    const children = item['children'];
    if (Array.isArray(children)) {
      for (const child of children) {
        if (results.length >= limit) {
          break;
        }
        if (child && typeof child === 'object') {
          this.collectDocumentSymbol(
            child as Record<string, unknown>,
            uri,
            serverName,
            results,
            limit,
            name,
          );
        }
      }
    }
  }
}
