import { describe, expect, it } from 'vitest';
import type { ParameterSchema } from '../../types/index.js';
import { normalizeToolSchema } from '../jsonSchema.js';
import { collectLocalPaths } from '../schemaPaths.js';
import { ToolValidator } from '../ToolValidator.js';

const validator = new ToolValidator();

/** Normalize a server's schema for one parameter `v`, then validate a value for it. */
function check(value: unknown, v: unknown, rest: Record<string, unknown> = {}) {
  const root = normalizeToolSchema({ type: 'object', properties: { v }, ...rest });
  return validator.validateValue(value, root.properties.v!, 'v', root);
}

const ref = (kinds: string[]) => ({
  type: 'object',
  properties: { kind: { type: 'string', enum: kinds }, id: { type: 'string', minLength: 1 } },
  required: ['kind', 'id'],
  additionalProperties: false,
});

describe('unions', () => {
  // Regression: a union has no `type`, was listed as a string, and so could be
  // sent neither as an object (rejected here) nor as a string (rejected there).
  const collection = { description: 'Where to file it.', anyOf: [ref(['collection']), { type: 'null' }] };
  const parent = { anyOf: [ref(['sceneObject']), { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false }] };

  it('shows the model every branch', () => {
    const { properties } = normalizeToolSchema({ type: 'object', properties: { collection } });
    expect(properties.collection).toMatchObject({
      description: 'Where to file it.',
      anyOf: [{ type: 'object', required: ['kind', 'id'] }, { type: 'null' }],
    });
    expect(properties.collection).not.toHaveProperty('type');
  });

  it('accepts a value of any branch, null included, at any depth', () => {
    expect(check({ kind: 'collection', id: 'c1' }, collection)).toEqual({ valid: true });
    expect(check(null, collection)).toEqual({ valid: true });
    expect(check({ key: 'body' }, parent)).toEqual({ valid: true });
    const items = { type: 'array', items: { type: 'object', properties: { collection, parent } } };
    expect(check([{ collection: { kind: 'collection', id: 'c1' }, parent: { key: 'body' } }], items)).toEqual({ valid: true });
  });

  it('says what each branch wanted', () => {
    expect(check('{"kind":"collection"}', collection).error)
      .toBe('v: matches none of the allowed forms (v: expected object, got string; v: expected null, got string)');
    expect(check({ kind: 'collection' }, collection).error).toContain('v.id: required property is missing');
  });

  it('accepts a value several oneOf branches match, leaving exclusivity to the server', () => {
    expect(check(5, { oneOf: [{ type: 'number', minimum: 10 }, { type: 'number', maximum: 9 }] }).valid).toBe(true);
  });

  it('requires every allOf part', () => {
    const schema = { allOf: [{ type: 'object', required: ['a'] }, { required: ['b'] }] };
    expect(check({ a: 1, b: 2 }, schema).valid).toBe(true);
    expect(check({ a: 1 }, schema).error).toBe('v.b: required property is missing');
  });
});

describe('other nodes without a single type', () => {
  it('checks type lists, const and null', () => {
    expect(check(null, { type: ['string', 'null'] }).valid).toBe(true);
    expect(check(1, { type: ['string', 'null'] }).error).toBe('v: expected string or null, got number');
    expect(check(false, { const: false }).valid).toBe(true);
    expect(check(true, { const: false }).valid).toBe(false);
    expect(check(null, { type: 'string' }).error).toBe('v: expected string, got null');
  });

  it.each([{}, true, { type: 'unknown' }, { type: ['string', 'unknown'] }, { not: { type: 'null' } }])(
    'leaves what it cannot interpret to the server: %j', schema => {
      for (const value of [1, 'x', null, [], {}]) expect(check(value, schema).valid).toBe(true);
    });

  it('checks the values of an open object', () => {
    const schema = { type: 'object', additionalProperties: { type: 'number' } };
    expect(check({ a: 1 }, schema).valid).toBe(true);
    expect(check({ a: 'x' }, schema).error).toBe('v.a: expected number, got string');
  });

  it('does not reject names a patternProperties may declare', () => {
    expect(check({ x_1: 1 }, { type: 'object', patternProperties: { '^x_': {} }, additionalProperties: false }).valid).toBe(true);
  });
});

describe('tuples', () => {
  it.each([
    { type: 'array', items: [{ type: 'number' }, { type: 'number' }], additionalItems: false },
    { type: 'array', prefixItems: [{ type: 'number' }, { type: 'number' }], items: false },
  ])('lists a uniform tuple as a plain array: %j', schema => {
    expect(normalizeToolSchema({ properties: { v: schema } }).properties.v).toEqual({ type: 'array', items: { type: 'number' } });
  });

  it('allows any position for a mixed tuple, and anything after an open one', () => {
    const items = [{ type: 'number' }, { type: 'string' }];
    expect(check([1, 'a'], { type: 'array', items, additionalItems: false }).valid).toBe(true);
    expect(check([true], { type: 'array', items, additionalItems: false }).valid).toBe(false);
    expect(check([1, 'a', true], { type: 'array', items }).valid).toBe(true);
  });
});

describe('references', () => {
  const tree = { type: 'object', properties: { name: { type: 'string' }, children: { type: 'array', items: { $ref: '#/$defs/tree' } } }, required: ['name'] };

  it.each(['$defs', 'definitions'])('follows recursive references under %s', container => {
    const recursive = JSON.parse(JSON.stringify(tree).replaceAll('$defs', container));
    const rest = { [container]: { tree: recursive } };
    const v = { $ref: `#/${container}/tree` };
    expect(check({ name: 'a', children: [{ name: 'b' }] }, v, rest).valid).toBe(true);
    expect(check({ name: 'a', children: [{}] }, v, rest).error).toBe('v.children[0].name: required property is missing');
  });

  it('drops references with no target and survives a self-reference', () => {
    expect(normalizeToolSchema({ properties: { v: { $ref: 'https://example.com/s.json' } } }).properties.v).toEqual({});
    expect(check(1, { $ref: '#/$defs/loop' }, { $defs: { loop: { $ref: '#/$defs/loop' } } }).valid).toBe(true);
  });

  it('reads a root that is only a reference', () => {
    const root = normalizeToolSchema({ $ref: '#/definitions/Input', definitions: { Input: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } } });
    expect(root).toMatchObject({ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] });
  });
});

it('omits root combinators, which providers reject', () => {
  expect(normalizeToolSchema({ type: 'object', properties: {}, oneOf: [{ required: ['a'] }] })).toEqual({ type: 'object', properties: {} });
});

it('authorizes a local path inside a union, reference or open object', () => {
  const path: ParameterSchema = { type: 'string', format: 'local-path' };
  const schema = {
    type: 'object' as const,
    properties: {
      union: { anyOf: [path, { type: 'null' as const }] },
      ref: { $ref: '#/$defs/path' },
      map: { type: 'object' as const, additionalProperties: path },
    },
    $defs: { path },
  };
  expect(collectLocalPaths({ union: '/a', ref: '/b', map: { x: '/c' } }, schema)).toEqual(['/a', '/b', '/c']);
});
