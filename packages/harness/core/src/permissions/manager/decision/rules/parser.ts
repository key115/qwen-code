/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 规则字符串的解析与序列化。格式：`工具名` 或 `工具名(内容)`。
// 只管字符串层面，内容的含义由宿主自检判断。
// ルール文字列の解析とシリアライズ。形式: `ツール名` または `ツール名(内容)`。
// 文字列レベルだけを扱い、内容の意味はホスト側のチェッカーが判断する。
// 【補足】このファイルの役割: settings.json の permissions.allow/deny/ask に書かれた文字列
// （例: 'Bash(npm run test:*)', 'Read(./src/**)'）を { toolName, ruleContent } に分解し、逆に文字列へ戻す。
// matching.ts や file-read.ts などから permissionRuleValueFromString が呼ばれる。

import type { PermissionRuleValue } from '../types/decision.js';

// 旧工具名归一。别名表由宿主装配时注入（工具改名是宿主的历史，组件不内置）；
// 未注入时原样返回。
// 旧ツール名を正規化する。別名表はホストが組み立て時に注入する（ツール名の変更はホストの歴史であり、
// コンポーネントには組み込まない）。注入されていなければそのまま返す。
// 【補足】例: 古い設定に書かれた旧名を現在の正式名に読み替えるため。
export function normalizeLegacyToolName(
  name: string,
  aliases: Record<string, string> = {},
): string {
  const canonical = aliases[name];
  if (canonical !== undefined) {
    return canonical;
  }
  return name;
}

// 反查映射到某规范名的所有旧名。
// ある正式名に対応付けられた旧名をすべて逆引きする。
export function getLegacyToolNames(
  canonicalName: string,
  aliases: Record<string, string> = {},
): string[] {
  const result: string[] = [];
  const legacyNames = Object.keys(aliases);
  for (const legacy of legacyNames) {
    if (aliases[legacy] === canonicalName) {
      result.push(legacy);
    }
  }
  return result;
}

// 转义顺序：先反斜杠后括号，否则新加的反斜杠会被二次转义。
// 反转义（unescapeRuleContent）顺序相反。
// エスケープの順序: 先にバックスラッシュ、次に括弧。逆にすると括弧用に追加したバックスラッシュが二重にエスケープされる。
// エスケープ解除（unescapeRuleContent）は逆の順序で行う。
// 【補足】例: 内容 'echo (a)' → 'echo \(a\)'。括弧がルールの区切りと誤認されないようにする。
export function escapeRuleContent(content: string): string {
  return content
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

export function unescapeRuleContent(content: string): string {
  return content
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/\\\\/g, '\\');
}

// 前面有奇数个连续反斜杠视为被转义。
// 直前に奇数個の連続したバックスラッシュがあれば、その文字はエスケープされているとみなす。
// 【補足】findFirstUnescapedChar は先頭から、findLastUnescapedChar は末尾から、エスケープされていない文字を探す。
function findFirstUnescapedChar(str: string, char: string): number {
  for (let i = 0; i < str.length; i++) {
    if (str[i] === char) {
      let backslashCount = 0;
      let j = i - 1;
      while (j >= 0 && str[j] === '\\') {
        backslashCount++;
        j--;
      }
      if (backslashCount % 2 === 0) {
        return i;
      }
    }
  }
  return -1;
}

function findLastUnescapedChar(str: string, char: string): number {
  for (let i = str.length - 1; i >= 0; i--) {
    if (str[i] === char) {
      let backslashCount = 0;
      let j = i - 1;
      while (j >= 0 && str[j] === '\\') {
        backslashCount++;
        j--;
      }
      if (backslashCount % 2 === 0) {
        return i;
      }
    }
  }
  return -1;
}

// 畸形输入一律退化成整串当工具名：规则来自用户配置，不能因一条坏规则崩掉解析。
// 空内容或单独 *（如 Bash()、Bash(*)）等价于整工具规则，不带 ruleContent。
// 不正な入力はすべて「文字列全体をツール名」として扱う: ルールはユーザー設定から来るので、1 つの壊れたルールで
// 解析全体を落とすわけにはいかない。
// 空の内容や単独の *（例: Bash()、Bash(*)）はツール全体のルールと等価で、ruleContent を持たない。
// 【補足】判定手順:
// 1. エスケープされていない最初の '(' を探す。なければツール名だけのルール
// 2. 最後の ')' を探し、無い・位置が不正・末尾でない場合は不正として全体をツール名扱い
// 3. '(' より前をツール名、括弧内を内容とし、内容のエスケープを解除して返す
export function permissionRuleValueFromString(
  ruleString: string,
  aliases: Record<string, string> = {},
): PermissionRuleValue {
  const openParenIndex = findFirstUnescapedChar(ruleString, '(');
  if (openParenIndex === -1) {
    return { toolName: normalizeLegacyToolName(ruleString, aliases) };
  }

  const closeParenIndex = findLastUnescapedChar(ruleString, ')');
  if (closeParenIndex === -1 || closeParenIndex <= openParenIndex) {
    return { toolName: normalizeLegacyToolName(ruleString, aliases) };
  }

  if (closeParenIndex !== ruleString.length - 1) {
    return { toolName: normalizeLegacyToolName(ruleString, aliases) };
  }

  const toolName = ruleString.substring(0, openParenIndex);
  const rawContent = ruleString.substring(openParenIndex + 1, closeParenIndex);

  if (!toolName) {
    return { toolName: normalizeLegacyToolName(ruleString, aliases) };
  }

  if (rawContent === '' || rawContent === '*') {
    return { toolName: normalizeLegacyToolName(toolName, aliases) };
  }

  const ruleContent = unescapeRuleContent(rawContent);
  return { toolName: normalizeLegacyToolName(toolName, aliases), ruleContent };
}

// 【補足】permissionRuleValueFromString の逆変換。内容をエスケープして 'ツール名(内容)' を作る。
export function permissionRuleValueToString(
  ruleValue: PermissionRuleValue,
): string {
  if (!ruleValue.ruleContent) {
    return ruleValue.toolName;
  }
  const escapedContent = escapeRuleContent(ruleValue.ruleContent);
  return `${ruleValue.toolName}(${escapedContent})`;
}
