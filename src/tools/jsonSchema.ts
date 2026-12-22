/**
 * JSON Schema handling for tool parameters that Ally did not author.
 *
 * `normalizeToolSchema` turns a server's schema into the subset every model
 * provider accepts and ToolValidator understands. It may only loosen: anything
 * it cannot express is left out, never replaced by a guess, because a schema
 * stricter than the server's would block calls the server accepts. The server
 * remains the authority on its own arguments. Size, range and pattern limits
 * are left out too: local runtimes compile schemas to grammars, and some fail
 * the whole request on a large bound or an unsupported pattern.
 */

import type { ParameterSchema, SchemaType, ToolParameters } from '../types/index.js';

export type SchemaNode = ParameterSchema | ToolParameters;

const SCHEMA_TYPES: readonly SchemaType[] = ['string', 'number', 'integer', 'boolean', 'array', 'object', 'null'];

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Resolve a `#...` JSON pointer in `root`; undefined when it names no schema. */
export function resolveSchemaRef(root: SchemaNode | JsonObject, ref: string): ParameterSchema | undefined {
  if (ref !== '#' && !ref.startsWith('#/')) return undefined;
  let node: unknown = root;
  for (const token of ref.split('/').slice(1)) {
    let key: string;
    try {
      key = decodeURIComponent(token).replaceAll('~1', '/').replaceAll('~0', '~');
    } catch {
      return undefined;
    }
    if (typeof node !== 'object' || node === null || !Object.hasOwn(node, key)) return undefined;
    node = (node as JsonObject)[key];
  }
  return isObject(node) ? node : undefined;
}

/**
 * Convert a tool's input schema. Combinators at the root are omitted because
 * providers reject them there; the server still enforces them.
 */
export function normalizeToolSchema(input: unknown): ToolParameters {
  const source = isObject(input) ? input : {};
  const { $defs, definitions } = normalizeNode(source);
  // Some generators name the root and leave only a reference to it.
  const target = source.properties === undefined && typeof source.$ref === 'string'
    ? resolveSchemaRef(source, source.$ref)
    : undefined;
  const { properties, required, additionalProperties, patternProperties } = normalizeNode(target ?? source);
  const result: ToolParameters = {
    type: 'object',
    properties: properties ?? {},
    ...(required && { required }),
    ...(additionalProperties !== undefined && { additionalProperties }),
    ...(patternProperties && { patternProperties }),
    ...($defs && { $defs }),
    ...(definitions && { definitions }),
  };
  dropDanglingRefs(result, result);
  return result;
}

function normalizeNode(source: unknown): ParameterSchema {
  // `true` allows anything. `false` has no portable form, so it is left open.
  if (!isObject(source)) return {};
  const result: ParameterSchema = {};

  if (typeof source.$ref === 'string') result.$ref = source.$ref;

  const type = normalizeType(source.type);
  if (type) result.type = type;
  if (typeof source.description === 'string' && source.description) result.description = source.description;
  if (Array.isArray(source.enum)) result.enum = source.enum;
  if (Object.hasOwn(source, 'const')) result.const = source.const;

  for (const keyword of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = source[keyword];
    if (Array.isArray(branches) && branches.length > 0) result[keyword] = branches.map(normalizeNode);
  }
  for (const keyword of ['properties', 'patternProperties', '$defs', 'definitions'] as const) {
    const children = source[keyword];
    if (isObject(children)) {
      result[keyword] = Object.fromEntries(
        Object.entries(children).map(([name, child]) => [name, normalizeNode(child)]),
      );
    }
  }

  if (Array.isArray(source.required) && source.required.length > 0) {
    result.required = source.required.filter((name): name is string => typeof name === 'string');
  }
  if (typeof source.additionalProperties === 'boolean') {
    result.additionalProperties = source.additionalProperties;
  } else if (isObject(source.additionalProperties)) {
    result.additionalProperties = normalizeNode(source.additionalProperties);
  }

  normalizeItems(source, result);
  return result;
}

function normalizeType(type: unknown): ParameterSchema['type'] {
  const names = Array.isArray(type) ? type : [type];
  // One unknown name makes the whole constraint unknown: keeping the others
  // would reject values the server allows.
  if (names.length === 0 || !names.every((name): name is SchemaType => SCHEMA_TYPES.includes(name as SchemaType))) {
    return undefined;
  }
  return names.length === 1 ? names[0] : names;
}

/**
 * Tuples are spelled differently across drafts and rejected by some providers.
 * List them as an array whose items may take any of the positions' schemas.
 */
function normalizeItems(source: JsonObject, result: ParameterSchema): void {
  const draft7 = Array.isArray(source.items);
  const positions = draft7 ? source.items as unknown[] : source.prefixItems;
  if (!Array.isArray(positions)) {
    if (isObject(source.items)) result.items = normalizeNode(source.items);
    return;
  }

  const rest = draft7 ? source.additionalItems : source.items;
  const members = positions.map(normalizeNode);
  if (rest !== false) members.push(normalizeNode(rest));
  const unique = [...new Map(members.map(member => [JSON.stringify(member), member])).values()];
  if (unique.length === 0 || unique.some(member => Object.keys(member).length === 0)) result.items = {};
  else result.items = unique.length === 1 ? unique[0] : { anyOf: unique };
}

/** Remove references that normalization left without a target (or that were external). */
function dropDanglingRefs(node: SchemaNode, root: ToolParameters): void {
  const schema = node as ParameterSchema;
  if (schema.$ref !== undefined && !resolveSchemaRef(root, schema.$ref)) delete schema.$ref;
  const children = [
    ...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? []),
    ...Object.values(schema.properties ?? {}),
    ...Object.values(schema.patternProperties ?? {}),
    ...Object.values(schema.$defs ?? {}),
    ...Object.values(schema.definitions ?? {}),
    ...(schema.items ? [schema.items] : []),
    ...(typeof schema.additionalProperties === 'object' ? [schema.additionalProperties] : []),
  ];
  for (const child of children) dropDanglingRefs(child, root);
}
