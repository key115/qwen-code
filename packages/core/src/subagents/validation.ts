/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { SubagentError, SubagentErrorCode } from './types.js';
import type { SubagentConfig, ValidationResult } from './types.js';
import type { RunConfig } from '../agents/runtime/agent-types.js';
import { resolveModelId } from '../utils/modelId.js';

/**
 * Validates subagent configurations to ensure they are well-formed
 * and compatible with the runtime system.
 *
 * 日本語
 * サブエージェントの設定に必要な形式を満たし、ランタイムと互換性があるか検証します。
 */
export class SubagentValidator {
  /**
   * Validates a complete subagent configuration.
   *
   *
   * 日本語
   * サブエージェントの設定全体を検証します。
   * @param config - The subagent configuration to validate
   *
   * 検証するサブエージェント設定です。
   * @returns ValidationResult with errors and warnings
   *
   * エラーと警告を含む ValidationResult です。
   */
  validateConfig(config: SubagentConfig): ValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (
      config.executionBackend !== undefined &&
      config.executionBackend !== 'container'
    ) {
      errors.push('executionBackend must be "container" when provided');
    }

    const nameValidation = this.validateName(config.name);
    if (!nameValidation.isValid) {
      errors.push(...nameValidation.errors);
    }

    if (!config.description || config.description.trim().length === 0) {
      errors.push('Description is required and cannot be empty');
    } else if (config.description.length > 1000) {
      warnings.push(
        'Description is quite long (>1,000 chars), consider shortening for better readability',
      );
    }

    const promptValidation = this.validateSystemPrompt(config.systemPrompt);
    if (!promptValidation.isValid) {
      errors.push(...promptValidation.errors);
    }
    warnings.push(...promptValidation.warnings);

    if (config.tools) {
      const toolsValidation = this.validateTools(config.tools);
      if (!toolsValidation.isValid) {
        errors.push(...toolsValidation.errors);
      }
      warnings.push(...toolsValidation.warnings);
    }

    if (config.disallowedTools && config.disallowedTools.length > 0) {
      const disallowedValidation = this.validateTools(config.disallowedTools);
      if (!disallowedValidation.isValid) {
        errors.push(...disallowedValidation.errors);
      }
      warnings.push(...disallowedValidation.warnings);
    }

    if (config.model) {
      const modelValidation = this.validateModel(config.model);
      if (!modelValidation.isValid) {
        errors.push(...modelValidation.errors);
      }
      warnings.push(...modelValidation.warnings);
    }

    if (config.runConfig) {
      const runValidation = this.validateRunConfig(config.runConfig);
      if (!runValidation.isValid) {
        errors.push(...runValidation.errors);
      }
      warnings.push(...runValidation.warnings);
    }

    return {
      isValid: errors.length === 0,
      errors,
      warnings,
    };
  }

  /**
   * Validates a subagent name.
   * Names must be valid identifiers that can be used in file paths and tool calls.
   *
   *
   * 日本語
   * サブエージェントの名前を検証します。
   * ファイルパスやツール呼び出しで使える識別子である必要があります。
   * @param name - The name to validate
   *
   * 検証する名前です。
   * @returns ValidationResult
   *
   * ValidationResult です。
   */
  validateName(name: string): ValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!name || name.trim().length === 0) {
      errors.push('Name is required and cannot be empty');
      return { isValid: false, errors, warnings };
    }

    const trimmedName = name.trim();

    if (trimmedName.length < 2) {
      errors.push('Name must be at least 2 characters long');
    }

    if (trimmedName.length > 50) {
      errors.push('Name must be 50 characters or less');
    }

    const validNameRegex = /^[\p{L}\p{N}_-]+$/u;
    if (!validNameRegex.test(trimmedName)) {
      errors.push(
        'Name can only contain letters, numbers, hyphens, and underscores',
      );
    }

    if (trimmedName.startsWith('-') || trimmedName.startsWith('_')) {
      errors.push('Name cannot start with a hyphen or underscore');
    }

    if (trimmedName.endsWith('-') || trimmedName.endsWith('_')) {
      errors.push('Name cannot end with a hyphen or underscore');
    }

    // Check for reserved names. `main` is the sentinel used by the /stats
    // attribution pipeline to label the main (non-subagent) conversation;
    // a subagent named `main` would collide with that sentinel and be
    // silently merged into the main bucket.
    //
    // 日本語
    // 予約名を確認します。/stats は main を、
    // サブエージェント以外のメイン会話を示す特別な値として使います。
    // サブエージェントに main と名付けるとこの値と衝突し、
    // メイン会話の集計へ通知なく混ざります。
    const reservedNames = [
      'self',
      'system',
      'user',
      'model',
      'tool',
      'config',
      'default',
      'main',
    ];
    if (reservedNames.includes(trimmedName.toLowerCase())) {
      errors.push(`"${trimmedName}" is a reserved name and cannot be used`);
    }

    // Only warn about naming conventions for names that contain case distinctions
    //
    // 日本語
    // 大文字と小文字を区別する文字が名前に含まれる場合だけ、命名規則について警告します。
    if (
      trimmedName !== trimmedName.toLowerCase() &&
      /[a-zA-Z]/.test(trimmedName)
    ) {
      warnings.push('Consider using lowercase names for consistency');
    }

    if (trimmedName.includes('_') && trimmedName.includes('-')) {
      warnings.push(
        'Consider using either hyphens or underscores consistently, not both',
      );
    }

    return {
      isValid: errors.length === 0,
      errors,
      warnings,
    };
  }

  /**
   * Validates a system prompt.
   *
   *
   * 日本語
   * システムプロンプトを検証します。
   * @param prompt - The system prompt to validate
   *
   * 検証するシステムプロンプトです。
   * @returns ValidationResult
   *
   * ValidationResult です。
   */
  validateSystemPrompt(prompt: string): ValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!prompt || prompt.trim().length === 0) {
      errors.push('System prompt is required and cannot be empty');
      return { isValid: false, errors, warnings };
    }

    const trimmedPrompt = prompt.trim();

    if (trimmedPrompt.length < 10) {
      errors.push('System prompt must be at least 10 characters long');
    }

    if (trimmedPrompt.length > 10000) {
      warnings.push(
        'System prompt is quite long (>10,000 characters), consider shortening',
      );
    }

    return {
      isValid: errors.length === 0,
      errors,
      warnings,
    };
  }

  /**
   * Validates a list of tool names.
   *
   *
   * 日本語
   * ツール名の一覧を検証します。
   * @param tools - Array of tool names to validate
   *
   * 検証するツール名の配列です。
   * @returns ValidationResult
   *
   * ValidationResult です。
   */
  validateTools(tools: string[]): ValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!Array.isArray(tools)) {
      errors.push('Tools must be an array of strings');
      return { isValid: false, errors, warnings };
    }

    if (tools.length === 0) {
      warnings.push(
        'Empty tools array - subagent will inherit all available tools (any disallowedTools still apply)',
      );
      return { isValid: true, errors, warnings };
    }

    const uniqueTools = new Set(tools);
    if (uniqueTools.size !== tools.length) {
      warnings.push('Duplicate tool names found in tools array');
    }

    for (const tool of tools) {
      if (typeof tool !== 'string') {
        errors.push(`Tool name must be a string, got: ${typeof tool}`);
        continue;
      }

      if (tool.trim().length === 0) {
        errors.push('Tool name cannot be empty');
        continue;
      }
    }

    return {
      isValid: errors.length === 0,
      errors,
      warnings,
    };
  }

  /**
   * Validates a subagent model selector.
   *
   *
   * 日本語
   * サブエージェントのモデル指定を検証します。
   * @param model - Model selector to validate
   *
   * 検証するモデル指定です。
   * @returns ValidationResult
   *
   * ValidationResult です。
   */
  validateModel(model: string): ValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (typeof model !== 'string' || model.trim().length === 0) {
      errors.push('Model must be a non-empty string');
      return {
        isValid: false,
        errors,
        warnings,
      };
    }

    try {
      resolveModelId(model);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : 'Invalid model');
    }

    if (model.trim() === 'inherit') {
      warnings.push(
        'Explicit "inherit" is optional because omitting the model uses the main conversation model',
      );
    }

    return {
      isValid: errors.length === 0,
      errors,
      warnings,
    };
  }

  /**
   * Validates runtime configuration.
   *
   *
   * 日本語
   * 実行時の設定を検証します。
   * @param runConfig - Partial run configuration to validate
   *
   * 検証する部分的な実行設定です。
   * @returns ValidationResult
   *
   * ValidationResult です。
   */
  validateRunConfig(runConfig: RunConfig): ValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (runConfig.max_time_minutes !== undefined) {
      if (typeof runConfig.max_time_minutes !== 'number') {
        errors.push('max_time_minutes must be a number');
      } else if (runConfig.max_time_minutes <= 0) {
        errors.push('max_time_minutes must be greater than 0');
      } else if (runConfig.max_time_minutes > 60) {
        warnings.push(
          'Very long execution time (>60 minutes) may cause resource issues',
        );
      }
    }

    if (runConfig.max_turns !== undefined) {
      if (typeof runConfig.max_turns !== 'number') {
        errors.push('max_turns must be a number');
      } else if (runConfig.max_turns <= 0) {
        errors.push('max_turns must be greater than 0');
      } else if (!Number.isInteger(runConfig.max_turns)) {
        errors.push('max_turns must be an integer');
      } else if (runConfig.max_turns > 100) {
        warnings.push(
          'Very high turn limit (>100) may cause long execution times',
        );
      }
    }

    return {
      isValid: errors.length === 0,
      errors,
      warnings,
    };
  }

  /**
   * Throws a SubagentError if validation fails.
   *
   *
   * 日本語
   * 検証に失敗した場合に SubagentError を投げます。
   * @param config - Configuration to validate
   *
   * 検証する設定です。
   * @param subagentName - Name for error context
   *
   * エラーの文脈に使う名前です。
   * @throws SubagentError if validation fails
   *
   * 検証に失敗した場合は SubagentError を投げます。
   */
  validateOrThrow(config: SubagentConfig, subagentName?: string): void {
    const result = this.validateConfig(config);
    if (!result.isValid) {
      throw new SubagentError(
        `Validation failed: ${result.errors.join(', ')}`,
        SubagentErrorCode.VALIDATION_ERROR,
        subagentName || config.name,
      );
    }
  }
}
