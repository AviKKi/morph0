// A small JSON Schema validator over the subset Morph0's host.call schemas use. Kotlin has the same
// subset (android/contracts, SchemaValidator.kt); the shared examples in schemas/ keep the two agreeing.
//
// Subset: type (one or a list; "integer" is a whole number), properties, required,
// additionalProperties (false or a schema), items, minItems, maxItems, enum, const, minimum, maximum,
// minLength, maxLength, pattern, oneOf, anyOf, $ref ("#/$defs/<name>"). Annotations (description,
// title, $comment, $defs, examples) are ignored. Any other keyword throws, so a schema can never
// silently mean less than it says.

export type Schema = { readonly [keyword: string]: unknown } | boolean;

const ANNOTATIONS = new Set(["description", "title", "$comment", "$defs", "$schema", "$id", "examples"]);
const KEYWORDS = new Set([
  "type", "properties", "required", "additionalProperties", "items", "minItems", "maxItems", "enum", "const",
  "minimum", "maximum", "minLength", "maxLength", "pattern", "oneOf", "anyOf", "$ref",
]);

/** Every way `value` breaks `schema`, as `"<path>: <problem>"` (`$` is the value itself). Empty when it conforms. */
export function validate(schema: Schema, value: unknown, root: Schema = schema): string[] {
  const errors: string[] = [];
  check(schema, value, "$", root, errors);
  return errors;
}

function check(schema: Schema, value: unknown, path: string, root: Schema, errors: string[]): void {
  if (schema === true) return;
  if (schema === false) return void errors.push(`${path}: not allowed`);
  for (const key of Object.keys(schema)) {
    if (!KEYWORDS.has(key) && !ANNOTATIONS.has(key)) throw new Error(`unsupported schema keyword ${key} at ${path}`);
  }
  const s = schema as Record<string, any>;
  if (s.$ref !== undefined) return check(resolveRef(s.$ref, root), value, path, root, errors);

  if (s.type !== undefined) {
    const types: string[] = Array.isArray(s.type) ? s.type : [s.type];
    if (!types.some((t) => isType(value, t))) return void errors.push(`${path}: expected ${types.join(" or ")}`);
  }
  if (s.enum !== undefined && !s.enum.some((e: unknown) => equal(e, value))) {
    errors.push(`${path}: expected one of ${s.enum.map((e: unknown) => JSON.stringify(e)).join(", ")}`);
  }
  if (s.const !== undefined && !equal(s.const, value)) errors.push(`${path}: expected ${JSON.stringify(s.const)}`);

  if (typeof value === "string") {
    const length = [...value].length;
    if (s.minLength !== undefined && length < s.minLength) errors.push(`${path}: shorter than ${s.minLength}`);
    if (s.maxLength !== undefined && length > s.maxLength) errors.push(`${path}: longer than ${s.maxLength}`);
    if (s.pattern !== undefined && !new RegExp(s.pattern, "u").test(value)) errors.push(`${path}: does not match ${s.pattern}`);
  }
  if (typeof value === "number") {
    if (s.minimum !== undefined && value < s.minimum) errors.push(`${path}: less than ${s.minimum}`);
    if (s.maximum !== undefined && value > s.maximum) errors.push(`${path}: more than ${s.maximum}`);
  }
  if (Array.isArray(value)) {
    if (s.minItems !== undefined && value.length < s.minItems) errors.push(`${path}: fewer than ${s.minItems} items`);
    if (s.maxItems !== undefined && value.length > s.maxItems) errors.push(`${path}: more than ${s.maxItems} items`);
    if (s.items !== undefined) value.forEach((item, i) => check(s.items, item, `${path}[${i}]`, root, errors));
  }
  if (isObject(value)) {
    for (const key of s.required ?? []) if (!(key in value)) errors.push(`${path}: missing ${key}`);
    const properties: Record<string, Schema> = s.properties ?? {};
    for (const [key, item] of Object.entries(value)) {
      if (key in properties) check(properties[key], item, `${path}.${key}`, root, errors);
      else if (s.additionalProperties === false) errors.push(`${path}: unexpected property ${key}`);
      else if (s.additionalProperties !== undefined) check(s.additionalProperties, item, `${path}.${key}`, root, errors);
    }
  }
  if (s.anyOf !== undefined && !s.anyOf.some((option: Schema) => validate(option, value, root).length === 0)) {
    errors.push(`${path}: matches none of anyOf`);
  }
  if (s.oneOf !== undefined) {
    const matches = s.oneOf.filter((option: Schema) => validate(option, value, root).length === 0).length;
    if (matches === 0) errors.push(`${path}: matches none of oneOf`);
    if (matches > 1) errors.push(`${path}: matches more than one of oneOf`);
  }
}

function resolveRef(ref: string, root: Schema): Schema {
  const match = /^#\/\$defs\/([^/]+)$/.exec(ref);
  const target = match && typeof root === "object" ? (root.$defs as Record<string, Schema> | undefined)?.[match[1]] : undefined;
  if (target === undefined) throw new Error(`unresolvable $ref ${ref}`);
  return target;
}

function isType(value: unknown, type: string): boolean {
  switch (type) {
    case "null": return value === null;
    case "boolean": return typeof value === "boolean";
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "array": return Array.isArray(value);
    case "object": return isObject(value);
    default: throw new Error(`unsupported schema type ${type}`);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => equal(x, b[i]));
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => k in b && equal(a[k], b[k]));
  }
  return false;
}
