/**
 * ToolValidator - Validates tool arguments against schemas
 *
 * Provides lightweight validation of tool arguments with enhanced error messages.
 * Includes value range validation, logical constraints, and tool-specific rules.
 */

import { isDeepStrictEqual } from 'node:util';
import { FunctionDefinition, ParameterSchema, ErrorType, SchemaType } from '../types/index.js';
import { BaseTool } from './BaseTool.js';
import { resolveSchemaRef, type SchemaNode } from './jsonSchema.js';

export interface ValidationResult {
  valid: boolean;
  error?: string;
  error_type?: ErrorType;
  suggestion?: string;
}

type ValueResult = { valid: boolean; error?: string };

/** Where `$ref` resolves, and the references already followed for the current value. */
interface SchemaScope {
  root: SchemaNode;
  refs: readonly string[];
}

const MAX_REPORTED_ALTERNATIVES = 4;

/** A validation failure that names the JSON path of the offending value. */
function fail(path: string, detail: string): ValueResult & { error: string } {
  return { valid: false, error: `${path}: ${detail}` };
}

/** The observed type, distinguishing an array from a plain object. */
function describe(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  return typeof value;
}

function matchesType(value: unknown, type: SchemaType): boolean {
  switch (type) {
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return Number.isInteger(value);
    case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'array': return Array.isArray(value);
    case 'null': return value === null;
    default: return typeof value === type;
  }
}

export class ToolValidator {

  /**
   * Validate tool arguments against the tool's function definition
   *
   * @param tool - The tool to validate arguments for
   * @param functionDef - The function definition containing parameter schema
   * @param args - The arguments provided by the LLM
   * @returns Validation result
   */
  validateArguments(
    tool: BaseTool,
    functionDef: FunctionDefinition,
    args: Record<string, any>
  ): ValidationResult {
    const params = functionDef.function.parameters;
    const required = params.required || [];

    // Model arguments are untrusted even when a provider labels them an object.
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      return { valid: false, error: 'Tool arguments must be an object', error_type: 'validation_error' };
    }

    // Check for required parameters
    for (const requiredParam of required) {
      if (!Object.hasOwn(args, requiredParam) || args[requiredParam] === undefined) {
        const example = this.generateExample(tool.name, params.properties, required);
        return {
          valid: false,
          error: `Missing required parameter '${requiredParam}' for ${tool.name}`,
          error_type: 'validation_error',
          suggestion: `Example: ${example}`,
        };
      }
    }

    // Type validation for provided parameters
    for (const [paramName, paramValue] of Object.entries(args)) {
      let paramSchema = Object.hasOwn(params.properties, paramName) ? params.properties[paramName] : undefined;
      if (!paramSchema && !params.patternProperties) {
        const additional = params.additionalProperties;
        if (additional === false) {
          return { valid: false, error: `${paramName}: property is not allowed by the schema`, error_type: 'validation_error' };
        }
        if (typeof additional === 'object') paramSchema = additional;
      }
      if (!paramSchema) continue;

      const typeValid = this.validateValue(paramValue, paramSchema, paramName, params);
      if (!typeValid.valid) {
        return {
          valid: false,
          error: `Invalid type in ${tool.name}: ${typeValid.error}`,
          error_type: 'validation_error',
        };
      }
    }

    // Apply tool-specific validation rules after the schema has established argument types
    const toolValidation = tool.validateArgs(args);
    if (toolValidation && !toolValidation.valid) {
      return {
        valid: false,
        error: toolValidation.error,
        error_type: (toolValidation.error_type as ErrorType) || 'validation_error',
        suggestion: toolValidation.suggestion,
      };
    }

    return { valid: true };
  }

  /**
   * Validate a value against a schema node, recursing through objects, arrays,
   * unions and references. Every failure names the JSON path of the offending
   * value so a model can correct exactly that field and retry.
   *
   * @param value - The value to check
   * @param schema - The schema node the value must satisfy
   * @param path - JSON path of `value`, used as the prefix for nested paths
   * @param root - The schema `$ref` pointers resolve in
   */
  validateValue(
    value: unknown,
    schema: ParameterSchema,
    path: string = '$',
    root: SchemaNode = schema
  ): ValueResult {
    return this.checkNode(value, schema, path, { root, refs: [] });
  }

  private checkNode(value: unknown, schema: ParameterSchema, path: string, scope: SchemaScope): ValueResult {
    if (value === undefined) return fail(path, 'value is undefined');

    const allowed = Object.hasOwn(schema, 'const') ? [schema.const] : schema.enum;
    if (allowed && !allowed.some(option => isDeepStrictEqual(option, value))) {
      const options = allowed.map(option => typeof option === 'string' ? option : JSON.stringify(option));
      return fail(path, `expected ${options.length === 1 ? '' : 'one of '}${options.join(', ')}, got ${JSON.stringify(value)}`);
    }

    if (schema.type !== undefined) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!types.some(type => matchesType(value, type))) {
        const got = types.includes('integer') && typeof value === 'number' ? String(value) : describe(value);
        return fail(path, `expected ${types.join(' or ')}, got ${got}`);
      }
    }

    // A reference that leads back to itself without descending adds nothing.
    if (schema.$ref !== undefined && !scope.refs.includes(schema.$ref)) {
      const target = resolveSchemaRef(scope.root, schema.$ref);
      if (target) {
        const result = this.checkNode(value, target, path, { ...scope, refs: [...scope.refs, schema.$ref] });
        if (!result.valid) return result;
      }
    }

    for (const part of schema.allOf ?? []) {
      const result = this.checkNode(value, part, path, scope);
      if (!result.valid) return result;
    }
    // oneOf is held only to "at least one": exclusivity can hinge on keywords
    // this validator does not check, so claiming two matches could be wrong.
    for (const branches of [schema.anyOf, schema.oneOf]) {
      if (!branches) continue;
      const result = this.checkAlternatives(value, branches, path, scope);
      if (!result.valid) return result;
    }

    if (Array.isArray(value)) return this.validateArray(value, schema, path, scope);
    if (typeof value === 'object' && value !== null) {
      return this.validateObject(value as Record<string, unknown>, schema, path, scope);
    }
    return { valid: true };
  }

  private checkAlternatives(
    value: unknown,
    branches: readonly ParameterSchema[],
    path: string,
    scope: SchemaScope
  ): ValueResult {
    const errors = new Set<string>();
    for (const branch of branches) {
      const result = this.checkNode(value, branch, path, scope);
      if (result.valid) return result;
      errors.add(result.error!);
    }
    if (errors.size === 1) return { valid: false, error: [...errors][0] };
    const reported = [...errors].slice(0, MAX_REPORTED_ALTERNATIVES);
    const omitted = errors.size - reported.length;
    return fail(path, `matches none of the allowed forms (${reported.join('; ')}${omitted > 0 ? `; and ${omitted} more` : ''})`);
  }

  private validateArray(
    value: readonly unknown[],
    schema: ParameterSchema,
    path: string,
    scope: SchemaScope
  ): ValueResult {
    // Caller-supplied schemas arrive unnormalized and may hold a tuple here.
    if (!schema.items || Array.isArray(schema.items)) return { valid: true };

    for (let i = 0; i < value.length; i++) {
      const item = this.checkNode(value[i], schema.items, `${path}[${i}]`, { root: scope.root, refs: [] });
      if (!item.valid) return item;
    }
    return { valid: true };
  }

  private validateObject(
    record: Record<string, unknown>,
    schema: ParameterSchema,
    path: string,
    scope: SchemaScope
  ): ValueResult {
    for (const name of schema.required ?? []) {
      if (!Object.hasOwn(record, name) || record[name] === undefined) {
        return fail(`${path}.${name}`, 'required property is missing');
      }
    }

    const declared = schema.properties ?? {};
    const inner: SchemaScope = { root: scope.root, refs: [] };
    // With patternProperties, an undeclared name may still be a declared one.
    const additional = schema.patternProperties ? undefined : schema.additionalProperties;
    for (const name of Object.keys(record)) {
      if (Object.hasOwn(declared, name)) continue;
      if (additional === false) return fail(`${path}.${name}`, 'property is not allowed by the schema');
      if (typeof additional === 'object') {
        const extra = this.checkNode(record[name], additional, `${path}.${name}`, inner);
        if (!extra.valid) return extra;
      }
    }

    for (const [name, propertySchema] of Object.entries(declared)) {
      if (!Object.hasOwn(record, name)) continue;
      const property = this.checkNode(record[name], propertySchema, `${path}.${name}`, inner);
      if (!property.valid) return property;
    }
    return { valid: true };
  }

  /**
   * Generate an example usage string for a tool
   */
  private generateExample(
    toolName: string,
    properties: Record<string, ParameterSchema>,
    required: string[]
  ): string {
    const exampleParams = required
      .map((paramName) => {
        const schema = properties[paramName];
        if (!schema) {
          return `${paramName}="value"`;
        }
        const exampleValue = this.getExampleValue(paramName, schema);
        return `${paramName}=${exampleValue}`;
      });

    return `${toolName}(${exampleParams.join(', ')})`;
  }

  /**
   * Generate an example value for a parameter
   */
  private getExampleValue(paramName: string, schema: ParameterSchema | undefined): string {
    // Parameter-specific examples
    const examples: Record<string, string> = {
      file_path: '"src/main.ts"',
      path: '"."',
      pattern: '"**/*.ts"',
      command: '"ls -la"',
      content: '"Hello world"',
      patch: '"@@ -1,1 +1,1 @@\\n-old\\n+new"',
      limit: '50',
      offset: '0',
      case_sensitive: 'false',
    };

    if (paramName in examples) {
      const example = examples[paramName];
      if (example !== undefined) {
        return example;
      }
    }

    if (!schema) {
      return '"value"';
    }

    const branch = schema.anyOf?.[0] ?? schema.oneOf?.[0];
    if (!schema.type && branch) return this.getExampleValue(paramName, branch);

    // Type-based examples
    switch (Array.isArray(schema.type) ? schema.type[0] : schema.type) {
      case 'string':
        return `"${paramName}_value"`;
      case 'number':
      case 'integer':
        return '0';
      case 'boolean':
        return 'false';
      case 'array':
        return '[]';
      case 'object':
        return '{}';
      default:
        return 'null';
    }
  }
}
