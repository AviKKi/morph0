// The JSON Schema subset every host.call schema is written in. Kotlin's validator
// (android/contracts) implements the same subset; host-calls.test.ts holds both to the shared examples.
import { describe, expect, test } from "nsh/test";
import { validate } from "../src/schema";

describe("validate", () => {
  test("accepts a value of the right type and names the path of a wrong one", () => {
    const schema = {
      type: "object",
      required: ["name", "size"],
      additionalProperties: false,
      properties: { name: { type: "string", minLength: 1 }, size: { type: "integer", minimum: 0 } },
    };
    expect(validate(schema, { name: "a", size: 3 })).toEqual([]);
    expect(validate(schema, { name: "a", size: 1.5 })).toEqual(["$.size: expected integer"]);
    expect(validate(schema, { name: "", size: 1 })).toEqual(["$.name: shorter than 1"]);
    expect(validate(schema, { name: "a" })).toEqual(["$: missing size"]);
    expect(validate(schema, { name: "a", size: 1, extra: true })).toEqual(["$: unexpected property extra"]);
    expect(validate(schema, [])).toEqual(["$: expected object"]);
  });

  test("type lists, null, enum and const", () => {
    expect(validate({ type: ["string", "null"] }, null)).toEqual([]);
    expect(validate({ type: ["string", "null"] }, 3)).toEqual(["$: expected string or null"]);
    expect(validate({ enum: ["a", "b"] }, "c")).toEqual(['$: expected one of "a", "b"']);
    expect(validate({ const: true }, false)).toEqual(["$: expected true"]);
  });

  test("arrays check every item and their length", () => {
    const schema = { type: "array", items: { type: "number" }, maxItems: 2 };
    expect(validate(schema, [1, 2])).toEqual([]);
    expect(validate(schema, [1, "x"])).toEqual(["$[1]: expected number"]);
    expect(validate(schema, [1, 2, 3])).toEqual(["$: more than 2 items"]);
  });

  test("patterns, maximum and additionalProperties schemas", () => {
    expect(validate({ type: "string", pattern: "^#[0-9a-f]{6}$" }, "#00ff00")).toEqual([]);
    expect(validate({ type: "string", pattern: "^#[0-9a-f]{6}$" }, "red")).toEqual(["$: does not match ^#[0-9a-f]{6}$"]);
    expect(validate({ type: "number", maximum: 10 }, 11)).toEqual(["$: more than 10"]);
    const map = { type: "object", additionalProperties: { type: "string" } };
    expect(validate(map, { a: "x", b: 1 })).toEqual(["$.b: expected string"]);
  });

  test("oneOf needs exactly one match; anyOf at least one", () => {
    const ok = { type: "object", required: ["ok"], properties: { ok: { const: true }, value: {} } };
    const fail = { type: "object", required: ["ok", "error"], properties: { ok: { const: false }, error: { type: "string" } } };
    expect(validate({ oneOf: [ok, fail] }, { ok: true, value: 1 })).toEqual([]);
    expect(validate({ oneOf: [ok, fail] }, { ok: false })).toEqual(["$: matches none of oneOf"]);
    expect(validate({ oneOf: [{ type: "number" }, { type: "integer" }] }, 1)).toEqual(["$: matches more than one of oneOf"]);
    expect(validate({ anyOf: [{ type: "number" }, { type: "integer" }] }, 1)).toEqual([]);
  });

  test("$ref resolves against the root's $defs", () => {
    const root = { $defs: { id: { type: "string", pattern: "^[a-z]+$" } } };
    expect(validate({ $ref: "#/$defs/id" }, "abc", root)).toEqual([]);
    expect(validate({ $ref: "#/$defs/id" }, "ABC", root)).toEqual(["$: does not match ^[a-z]+$"]);
  });

  test("a keyword outside the subset is a schema error, not a silent pass", () => {
    expect(() => validate({ type: "string", format: "email" }, "a")).toThrow("unsupported schema keyword format");
  });
});
