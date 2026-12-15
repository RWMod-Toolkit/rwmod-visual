import { describe, expect, it } from "vitest";
import { EFFECT_FIELD_SPECS } from "./effect-fields.js";
import {
  ANIMATION_SESSION_ACTIONS,
  EFFECT_SESSION_ACTIONS,
  GRAPHQL_FIELD_OPERATIONS,
  GRAPHQL_OPERATION_FIELDS,
  VISUAL_INTERFACE_OPERATIONS,
  VISUAL_OPERATION_CONTRACTS,
  VISUAL_WORKER_OPERATIONS,
  type JSONSchema,
} from "./operations.js";

function properties(schema: JSONSchema): Readonly<Record<string, JSONSchema>> {
  return schema["properties"] as Readonly<Record<string, JSONSchema>>;
}

describe("共享视觉操作契约", () => {
  it("从单一契约派生 worker 能力及 GraphQL 双向映射，保留字段别名", () => {
    const fields: string[] = [];
    for (const [operation, contract] of Object.entries(VISUAL_OPERATION_CONTRACTS)) {
      expect(GRAPHQL_OPERATION_FIELDS[operation]).toBe(contract.graphqlField);
      for (const field of [contract.graphqlField, ...(contract.graphqlAliases ?? [])]) {
        fields.push(field);
        expect(GRAPHQL_FIELD_OPERATIONS[field]).toBe(operation);
        expect(GRAPHQL_FIELD_OPERATIONS[GRAPHQL_OPERATION_FIELDS[operation]!]).toBe(operation);
      }
      expect(VISUAL_WORKER_OPERATIONS.includes(operation)).toBe(contract.worker);
      expect(contract.inputSchema["type"]).toBe("object");
      expect(properties(contract.inputSchema)).toBeTypeOf("object");
    }
    expect(new Set(fields).size).toBe(fields.length);
    expect(VISUAL_INTERFACE_OPERATIONS.graphql).toEqual(Object.keys(VISUAL_OPERATION_CONTRACTS));
    expect(new Set(Object.values(GRAPHQL_FIELD_OPERATIONS))).toEqual(new Set(VISUAL_INTERFACE_OPERATIONS.graphql));
    expect(VISUAL_WORKER_OPERATIONS).toContain("capabilities");
    expect(VISUAL_WORKER_OPERATIONS).toContain("plan");
    expect(VISUAL_WORKER_OPERATIONS).not.toContain("serve");
    expect(VISUAL_WORKER_OPERATIONS).not.toContain("assets");
    expect(VISUAL_WORKER_OPERATIONS).not.toContain("screenshot");
    expect(GRAPHQL_FIELD_OPERATIONS).toMatchObject({
      visualCapabilities: "capabilities", animationDocument: "animate", visualAnimate: "animate",
      effectPreview: "effect-preview", effectTrace: "effect-trace", effectScenario: "effect-scenario", effectAtlas: "effect-atlas", visualServer: "serve",
    });
  });

  it("输入 schema 可 JSON 往返且所有本地引用均能在各自 schema 中解析", () => {
    for (const contract of Object.values(VISUAL_OPERATION_CONTRACTS)) {
      for (const schema of [contract.inputSchema, contract.sessionInputSchema].filter((item): item is JSONSchema => item !== undefined)) {
        expect(JSON.parse(JSON.stringify(schema))).toEqual(schema);
        const inspect = (value: unknown): void => {
          if (Array.isArray(value)) { value.forEach(inspect); return; }
          if (typeof value !== "object" || value === null) return;
          const record = value as JSONSchema;
          if (typeof record["$ref"] === "string") {
            expect(record["$ref"]).toMatch(/^#\/\$defs\/[^/]+$/u);
            const name = record["$ref"].slice("#/$defs/".length);
            expect((schema["$defs"] as JSONSchema)[name], record["$ref"]).toBeDefined();
          }
          Object.values(record).forEach(inspect);
        };
        inspect(schema);
      }
    }
  });

  it("动画入口共享显式播放时间与源码时间字段", () => {
    for (const operation of ["unit", "animate", "render"]) {
      expect(properties(VISUAL_OPERATION_CONTRACTS[operation]!.inputSchema)).toMatchObject({
        playTime: { type: "number", minimum: 0 }, sourceTime: { type: "number", minimum: 0 }, time: { type: "number", minimum: 0 },
      });
    }
  });

  it("Effect 字段、别名和链键由清单覆盖，raw 与未知字段不被封死", () => {
    const schema = VISUAL_OPERATION_CONTRACTS["effect-edit"]!.inputSchema;
    const definitions = schema["$defs"] as Readonly<Record<string, JSONSchema>>;
    const values = definitions["effectValues"]!;
    const fields = properties(values);
    const expectedKeys = EFFECT_FIELD_SPECS.flatMap((field) => [field.key, ...(field.aliases ?? [])]);
    expect(Object.keys(fields).sort()).toEqual([...expectedKeys].sort());
    for (const field of EFFECT_FIELD_SPECS) {
      for (const key of [field.key, ...(field.aliases ?? [])]) {
        expect(fields[key]?.["x-effect-field"]).toEqual(field);
        expect(fields[key]?.["type"]).toEqual(["string", "number", "boolean"]);
      }
    }
    expect(values["additionalProperties"]).toEqual({ type: ["string", "number", "boolean"] });
    const variants = definitions["effectEditOperation"]!["oneOf"] as readonly JSONSchema[];
    expect(variants.map((variant) => properties(variant)["op"]!["const"])).toEqual(["set", "remove", "rename", "rename", "create", "chain"]);
    for (const variant of variants.filter((item) => properties(item)["occurrence"] !== undefined)) {
      expect(properties(variant)["occurrence"]).toMatchObject({ type: "integer", minimum: 1 });
    }
    expect(properties(variants[0]!)["key"]!["x-known-fields"]).toEqual(expectedKeys);
    expect(properties(variants[5]!)["key"]!["enum"]).toEqual(EFFECT_FIELD_SPECS.filter((field) => field.type === "effectRef").flatMap((field) => [field.key, ...(field.aliases ?? [])]));
    expect(properties(definitions["effectSpawn"]!)).toMatchObject({
      id: { type: "string" }, fieldOccurrence: { type: "integer", minimum: 1 }, at: { minimum: 0 }, count: { type: "integer", minimum: 1 },
      chance: { minimum: 0, maximum: 1 }, recursionLimit: { type: "integer", minimum: 0 },
      raw: { type: "string" }, rawParameters: { type: "object", additionalProperties: { type: "string" } },
    });
    expect(VISUAL_OPERATION_CONTRACTS["effect-atlas"]!.inputSchema["$defs"]).toEqual(definitions);
  });

  it("共享会话公开所有动作与 revision，确认只能使用 previewId", () => {
    const contract = VISUAL_OPERATION_CONTRACTS["effect-edit"]!;
    expect(EFFECT_SESSION_ACTIONS).toEqual(["read", "preview", "commit", "undo", "redo", "reload", "close"]);
    expect(properties(contract.inputSchema)["action"]).toBeUndefined();
    const schema = contract.sessionInputSchema!;
    const input = properties(schema);
    expect(input["action"]!["enum"]).toEqual(EFFECT_SESSION_ACTIONS);
    expect(Object.keys(input)).toEqual(expect.arrayContaining(["action", "sessionId", "expectedRevision", "previewId", "requestId", "source", "edit", "edits", "expectedHash", "rejectUnknown"]));
    expect(input["expectedRevision"]).toEqual({ type: "integer", minimum: 0 });
    expect(input["requestId"]).toEqual({ type: "string", minLength: 1, maxLength: 128 });
    const variants = schema["oneOf"] as readonly JSONSchema[];
    expect(variants).toEqual(expect.arrayContaining([
      { properties: { action: { enum: ["read", "preview"] } }, required: ["action", "project", "path"] },
      { not: { required: ["action"] }, required: ["project", "path"] },
      { properties: { action: { enum: ["undo", "redo", "reload", "close"] } }, required: ["action", "sessionId", "expectedRevision"] },
    ]));
    const commit = variants.find((variant) => properties(variant)?.["action"]?.["const"] === "commit")!;
    expect(commit["required"]).toEqual(["action", "sessionId", "expectedRevision", "previewId"]);
    expect(commit["not"]).toEqual({ anyOf: [{ required: ["source"] }, { required: ["edit"] }, { required: ["edits"] }] });
    expect(schema["not"]).toEqual({ required: ["edit", "edits"] });
  });

  it("动画编辑公开同一套 revision 事务动作", () => {
    const contract = VISUAL_OPERATION_CONTRACTS["animation-edit"]!;
    expect(ANIMATION_SESSION_ACTIONS).toEqual(EFFECT_SESSION_ACTIONS);
    expect(contract.graphqlAliases).toEqual(["animationEdit"]);
    const input = properties(contract.sessionInputSchema!);
    expect(input["action"]?.["enum"]).toEqual(ANIMATION_SESSION_ACTIONS);
    expect(Object.keys(input)).toEqual(expect.arrayContaining(["document", "source", "expectedHash", "sessionId", "expectedRevision", "previewId", "requestId"]));
  });
});
