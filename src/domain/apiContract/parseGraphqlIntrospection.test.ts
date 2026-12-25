import {
  buildASTSchema,
  introspectionFromSchema,
  parse as parseNative,
} from "graphql";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { AnalysisCancelledError } from "../analysisErrorCore.js";
import { API_CONTRACT_OPERATION } from "./apiContract.js";
import {
  GRAPHQL_CONTRACT_LIMITS,
  GRAPHQL_INTROSPECTION_PROFILE,
  graphqlContractSchema,
} from "./graphqlContract.js";
import type { GraphqlSourceDocument } from "./GraphqlDocuments.js";
import { parseGraphqlIntrospectionSteps } from "./parseGraphqlIntrospection.js";

const artifactOf = (content: string, name = "introspection.json") => ({
  path: `/fixtures/${name}`,
  sha256: createHash("sha256").update(content).digest("hex"),
  bytes: Buffer.byteLength(content),
});

const opsSource = (text: string): GraphqlSourceDocument => ({
  text,
  artifact: artifactOf(text, "operations.graphql"),
});

const run = (document: unknown, operations?: string) => {
  const serialized = JSON.stringify(document);
  const steps = parseGraphqlIntrospectionSteps(
    document,
    artifactOf(serialized),
    operations === undefined ? undefined : opsSource(operations),
  );
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
};

const successful = (document: unknown, operations?: string) => {
  const result = run(document, operations);
  if (!result.ok) throw result.error;
  return graphqlContractSchema.parse(result.value);
};

const introspectSdl = (sdl: string) =>
  introspectionFromSchema(buildASTSchema(parseNative(sdl)));

it("imports full SWAPI introspection JSON in both { __schema } and { data: { __schema } } envelopes", async () => {
  const bytes = await readFile(
    new URL(
      "../../../tests/fixtures/graphql/swapi.graphql.txt",
      import.meta.url,
    ),
  );
  const raw = introspectSdl(bytes.toString("utf8"));
  const direct = successful(raw);
  const wrapped = successful({ data: raw });

  expect(direct.format).toBe("graphql-introspection");
  expect(direct.decoder_profile).toBe(GRAPHQL_INTROSPECTION_PROFILE);
  expect(direct.model_roots.query).toBe("Root");
  expect(direct.types.some((row) => row.name.startsWith("__"))).toBe(false);
  expect(
    direct.types
      .filter((row) => row.kind === "scalar")
      .map((row) => row.name)
      .sort(),
  ).toEqual(["Boolean", "Float", "ID", "Int", "String"]);
  expect(direct.summary).toMatchObject({
    types: 58,
    fields: 243,
    definitions: 0,
    references: 0,
    diagnostics: 0,
  });
  expect(direct.source_coverage).toMatchObject({
    status: "complete-within-scope",
    schema_declarations: "complete",
    schema_model: "constructed",
    operations: "not-supplied",
  });
  expect(direct.types[0]?.source).toMatchObject({
    role: "schema",
    pointer: expect.stringMatching(/^\/__schema\/types\/\d+$/u),
  });
  expect(wrapped.types[0]?.source).toMatchObject({
    role: "schema",
    pointer: expect.stringMatching(/^\/data\/__schema\/types\/\d+$/u),
  });
  expect(wrapped.summary).toEqual(direct.summary);
  expect(wrapped.contract_id).not.toBe(direct.contract_id);
  expect(successful(raw).contract_id).toBe(direct.contract_id);
});

it("binds aliases, model-only fields, unknown fields and fragments against introspection JSON", () => {
  const raw = introspectSdl(
    "type Query { greeting: String item: Item } type Item { id: ID! title: String }",
  );
  const operations = [
    "query Main { hi: greeting __typename missing ...ItemFields ...MissingFrag ...Dup ...Dup }",
    "fragment ItemFields on Item { id title }",
    "fragment Dup on Query { greeting }",
    "fragment Dup on Query { greeting }",
  ].join("\n");
  const report = successful({ data: raw }, operations);
  const greetingField = report.fields.find(
    (row) => row.field_key === "Query.greeting",
  )!;
  expect(report.references).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        field_name: "greeting",
        response_key: "hi",
        parent_type_name: "Query",
        schema_field_id: greetingField.field_id,
        state: "resolved",
        reason: null,
      }),
      expect.objectContaining({
        field_name: "__typename",
        state: "model-only",
        reason: "no-introspection-source",
        schema_field_id: null,
      }),
      expect.objectContaining({
        field_name: "missing",
        state: "unknown",
        reason: "unknown-field",
        schema_field_id: null,
      }),
    ]),
  );
  expect(
    report.fragment_spreads.map((row) => [
      row.name,
      row.state,
      row.matching_definitions,
    ]),
  ).toEqual([
    ["ItemFields", "resolved", 1],
    ["MissingFrag", "missing", 0],
    ["Dup", "ambiguous", 2],
    ["Dup", "ambiguous", 2],
  ]);
  expect(report.source_coverage).toMatchObject({
    status: "partial",
    schema_declarations: "complete",
    schema_model: "constructed",
    operations: "complete",
  });
});

it("reports response envelope errors and marks coverage partial", () => {
  const raw = introspectSdl("type Query { ok: Boolean }");
  const report = successful({
    data: raw,
    errors: [{ message: "partial failure" }],
  });
  expect(report.diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: "introspection-response-errors",
        source_role: "schema",
        source: expect.objectContaining({ pointer: "/errors" }),
      }),
    ]),
  );
  expect(report.source_coverage.status).toBe("partial");
});

it("reports missing referenced types and keeps declarations when model construction fails", () => {
  const report = successful(
    {
      __schema: {
        queryType: { name: "Query" },
        mutationType: null,
        subscriptionType: null,
        types: [
          {
            kind: "OBJECT",
            name: "Query",
            interfaces: [],
            fields: [
              {
                name: "node",
                args: [],
                type: { kind: "OBJECT", name: "MissingType", ofType: null },
                isDeprecated: false,
                deprecationReason: null,
              },
            ],
          },
          {
            kind: "UNION",
            name: "Result",
            possibleTypes: [
              { kind: "OBJECT", name: "MissingMember", ofType: null },
            ],
          },
        ],
      },
    },
    "{ node { id } }",
  );
  expect(report.diagnostics.map((row) => row.code)).toEqual(
    expect.arrayContaining([
      "missing-referenced-type",
      "schema-model-unavailable",
    ]),
  );
  expect(report.types.map((row) => row.name)).toEqual(["Query", "Result"]);
  expect(report.source_coverage).toMatchObject({
    status: "partial",
    schema_declarations: "partial",
    schema_model: "unavailable",
  });
  expect(report.references[0]).toMatchObject({
    state: "unknown",
    reason: "schema-model-unavailable",
  });
});

it("diagnoses missing fields, inputFields, possibleTypes and enumValues arrays", () => {
  const report = successful({
    __schema: {
      queryType: { name: "Query" },
      types: [
        { kind: "OBJECT", name: "Query", fields: null },
        { kind: "INPUT_OBJECT", name: "Filter", inputFields: null },
        { kind: "UNION", name: "SearchResult", possibleTypes: null },
        { kind: "ENUM", name: "Status", enumValues: null },
      ],
    },
  });
  expect(
    report.diagnostics.filter(
      (row) => row.code === "incomplete-type-definition",
    ),
  ).toHaveLength(4);
  expect(report.source_coverage).toMatchObject({
    status: "partial",
    schema_declarations: "partial",
  });
});

it("diagnoses truncated and excessively nested ofType wrappers without overflowing", () => {
  let deep: Record<string, unknown> = {
    kind: "SCALAR",
    name: "String",
    ofType: null,
  };
  for (let index = 0; index <= GRAPHQL_CONTRACT_LIMITS.astDepth + 2; index++) {
    deep = { kind: "LIST", name: null, ofType: deep };
  }
  const report = successful({
    __schema: {
      queryType: { name: "Query" },
      types: [
        {
          kind: "OBJECT",
          name: "Query",
          interfaces: [],
          fields: [
            {
              name: "truncated",
              args: [],
              type: { kind: "LIST", name: null, ofType: null },
            },
            {
              name: "deep",
              args: [],
              type: deep,
            },
          ],
        },
      ],
    },
  });
  expect(report.diagnostics.map((row) => row.code)).toEqual(
    expect.arrayContaining(["truncated-type-ref", "type-ref-depth-exceeded"]),
  );
  expect(report.source_coverage.status).toBe("partial");
});

it("leaves duplicate field declarations ambiguous instead of resolving to one occurrence", () => {
  const report = successful(
    {
      __schema: {
        queryType: { name: "Query" },
        types: [
          {
            kind: "OBJECT",
            name: "Query",
            interfaces: [],
            fields: [
              {
                name: "value",
                args: [],
                type: { kind: "SCALAR", name: "String", ofType: null },
                isDeprecated: false,
                deprecationReason: null,
              },
              {
                name: "value",
                args: [],
                type: { kind: "SCALAR", name: "Int", ofType: null },
                isDeprecated: false,
                deprecationReason: null,
              },
            ],
          },
        ],
      },
    },
    "{ value }",
  );
  expect(report.fields).toHaveLength(2);
  expect(report.diagnostics.map((row) => row.code)).toContain(
    "duplicate-field-declaration",
  );
  expect(report.references[0]?.schema_field_id).toBeNull();
  expect(report.references[0]?.state).not.toBe("resolved");
  expect(report.source_coverage.status).toBe("partial");
});

it.each([
  ["non-object root", []],
  ["empty object", {}],
  ["null data envelope", { data: null }],
  ["missing types array", { __schema: {} }],
  [
    "both __schema and data.__schema",
    { __schema: { types: [] }, data: { __schema: { types: [] } } },
  ],
])(
  "refuses %s with AnalysisInputError and retains partial observation",
  (_name, doc) => {
    const result = run(doc);
    if (result.ok) throw new Error("Expected input refusal");
    expect(result.error._tag).toBe("AnalysisInputError");
    const partial = graphqlContractSchema.parse(
      result.error.partialObservation,
    );
    expect(partial.format).toBe("graphql-introspection");
    expect(partial.source_coverage.status).toBe("partial");
  },
);

it("retains partial declarations on cooperative cancellation", () => {
  const types = Array.from({ length: 300 }, (_, index) => ({
    kind: "OBJECT",
    name: `T${String(index)}`,
    interfaces: [],
    fields: [],
  }));
  const doc = { __schema: { queryType: { name: "T0" }, types } };
  const steps = parseGraphqlIntrospectionSteps(
    doc,
    artifactOf(JSON.stringify(doc)),
  );
  expect(steps.next().done).toBe(false);
  const cancellation = new AnalysisCancelledError(API_CONTRACT_OPERATION);
  const stopped = steps.throw(cancellation);
  if (!stopped.done || stopped.value.ok)
    throw new Error("Expected cancellation");
  expect(stopped.value.error).toBe(cancellation);
  const partial = graphqlContractSchema.parse(cancellation.partialObservation);
  expect(partial.format).toBe("graphql-introspection");
  expect(partial.source_coverage).toMatchObject({
    status: "partial",
    schema_declarations: "partial",
  });
});
