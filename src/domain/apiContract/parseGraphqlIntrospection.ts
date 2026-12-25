import {
  buildClientSchema,
  version,
  type GraphQLSchema,
  type IntrospectionSchema,
} from "graphql";
import { asRecord } from "../../kernel/isRecord.js";
import { AnalysisError } from "../analysisErrorBase.js";
import {
  AnalysisInputError,
  measuredHeapConstraint,
} from "../analysisErrorCore.js";
import { prefixedCanonicalId } from "../canonicalDigest.js";
import { knownCoverage } from "../coverageAccumulator.js";
import { jsonValueValidationSteps } from "../jsonValue.js";
import { isHostLimitFailure } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  API_CONTRACT_OPERATION,
  type ApiContractArtifact,
} from "./apiContract.js";
import {
  GRAPHQL_CONTRACT_LIMITS,
  type GraphqlContract,
  type GraphqlField,
  type GraphqlPointerSource,
  type GraphqlType,
} from "./graphqlContract.js";
import {
  GraphqlDocumentRefusal,
  parseGraphqlDocument,
  type GraphqlSourceDocument,
} from "./GraphqlDocuments.js";
import { GraphqlInventory } from "./GraphqlInventory.js";
import { collectGraphqlOperationFacts } from "./GraphqlOperationFacts.js";

const INTROSPECTION_TYPE_KINDS: Partial<Record<string, GraphqlType["kind"]>> = {
  OBJECT: "object",
  INTERFACE: "interface",
  INPUT_OBJECT: "input-object",
  SCALAR: "scalar",
  ENUM: "enum",
  UNION: "union",
};

const BUILTIN_SCALARS = new Set(["String", "Int", "Float", "Boolean", "ID"]);

const ROOT_TYPE_KEYS = [
  ["queryType", "query"],
  ["mutationType", "mutation"],
  ["subscriptionType", "subscription"],
] as const;

interface TypeReferenceRecord {
  readonly name: string;
  readonly pointer: string;
}

const schemaSource = (
  artifact: ApiContractArtifact,
  pointer: string,
): GraphqlPointerSource => ({
  role: "schema",
  sha256: artifact.sha256,
  pointer,
});

const inputFormatError = (message: string) =>
  new AnalysisInputError(API_CONTRACT_OPERATION, undefined, [
    { path: ["path"], reason: "invalid_format", message },
  ]);

const nonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

const applyWrappers = (
  leaf: string,
  wrappers: readonly ("NON_NULL" | "LIST")[],
): string => {
  let rendered = leaf;
  for (let index = wrappers.length - 1; index >= 0; index--) {
    rendered =
      wrappers[index] === "NON_NULL" ? `${rendered}!` : `[${rendered}]`;
  }
  return rendered;
};

export function* parseGraphqlIntrospectionSteps(
  document: unknown,
  schemaArtifact: ApiContractArtifact,
  operations?: GraphqlSourceDocument,
): Generator<void, Result<GraphqlContract, AnalysisError>> {
  const inventory = new GraphqlInventory(
    schemaArtifact,
    operations?.artifact ?? null,
    version,
    operations !== undefined,
    "graphql-introspection",
  );
  try {
    const issue = yield* jsonValueValidationSteps(document);
    if (issue !== undefined) throw inputFormatError(issue);

    const root = asRecord(document);
    if (root === undefined) {
      throw inputFormatError(
        "Expected a GraphQL introspection JSON object containing __schema or data.__schema.",
      );
    }

    const hasTopSchema = Object.hasOwn(root, "__schema");
    const dataEnvelope = asRecord(root.data);
    const hasDataSchema =
      dataEnvelope !== undefined && Object.hasOwn(dataEnvelope, "__schema");
    if (hasTopSchema && hasDataSchema) {
      throw inputFormatError(
        "GraphQL introspection JSON must not contain both __schema and data.__schema.",
      );
    }

    const rawSchemaValue = hasTopSchema
      ? root.__schema
      : hasDataSchema
        ? dataEnvelope.__schema
        : undefined;
    const basePointer = hasTopSchema ? "/__schema" : "/data/__schema";
    const rawSchema = asRecord(rawSchemaValue);
    if (rawSchema === undefined) {
      throw inputFormatError(
        "Expected a GraphQL introspection JSON object containing __schema or data.__schema.",
      );
    }

    if (Object.hasOwn(root, "errors")) {
      const errors = root.errors;
      const nonEmpty = Array.isArray(errors)
        ? errors.length > 0
        : errors !== null && errors !== undefined;
      if (nonEmpty) {
        inventory.diagnostic(
          "introspection-response-errors",
          "The introspection response envelope contains errors; reported schema declarations may be incomplete.",
          "schema",
          schemaSource(schemaArtifact, "/errors"),
        );
      }
    }

    if (!Array.isArray(rawSchema.types)) {
      throw inputFormatError(
        "GraphQL introspection __schema.types must be an array.",
      );
    }

    const referencedTypes: TypeReferenceRecord[] = [];
    let hasPartialDeclaration = false;

    const diagnose = (code: string, message: string, pointer: string) => {
      hasPartialDeclaration = true;
      inventory.diagnostic(
        code,
        message,
        "schema",
        schemaSource(schemaArtifact, pointer),
      );
    };

    const decodeTypeRef = (
      rawType: unknown,
      pointer: string,
    ): {
      readonly typeRef: string;
      readonly namedType: string;
      readonly truncated: boolean;
    } => {
      const wrappers: ("NON_NULL" | "LIST")[] = [];
      let current: unknown = rawType;
      while (true) {
        const record = asRecord(current);
        if (record === undefined || !nonEmptyString(record.kind)) {
          diagnose(
            "malformed-type-ref",
            "Introspection type reference is missing a valid kind.",
            pointer,
          );
          return {
            typeRef: applyWrappers("<unknown>", wrappers),
            namedType: "<unknown>",
            truncated: true,
          };
        }
        if (record.kind === "NON_NULL" || record.kind === "LIST") {
          wrappers.push(record.kind);
          if (wrappers.length > GRAPHQL_CONTRACT_LIMITS.astDepth) {
            diagnose(
              "type-ref-depth-exceeded",
              "Introspection type reference nesting exceeded the maximum depth allowance.",
              pointer,
            );
            return {
              typeRef: "<unknown>",
              namedType: "<unknown>",
              truncated: true,
            };
          }
          if (record.ofType === null || record.ofType === undefined) {
            diagnose(
              "truncated-type-ref",
              "Introspection type reference wrapper ended without an underlying ofType.",
              pointer,
            );
            return {
              typeRef: applyWrappers("<unknown>", wrappers),
              namedType: "<unknown>",
              truncated: true,
            };
          }
          current = record.ofType;
          continue;
        }
        if (!nonEmptyString(record.name)) {
          diagnose(
            "malformed-type-ref",
            "Introspection named type reference is missing a valid name.",
            pointer,
          );
          return {
            typeRef: applyWrappers("<unknown>", wrappers),
            namedType: "<unknown>",
            truncated: true,
          };
        }
        return {
          typeRef: applyWrappers(record.name, wrappers),
          namedType: record.name,
          truncated: false,
        };
      }
    };

    const readNamedRefList = (
      rawList: unknown,
      pointer: string,
      malformedCode: string,
      label: string,
    ): string[] => {
      if (!Array.isArray(rawList)) {
        diagnose(malformedCode, `${label} must be an array.`, pointer);
        return [];
      }
      const names: string[] = [];
      for (let index = 0; index < rawList.length; index++) {
        const entry = asRecord(rawList[index]);
        const entryPointer = `${pointer}/${String(index)}`;
        if (entry === undefined || !nonEmptyString(entry.name)) {
          diagnose(
            malformedCode,
            `${label} entry is missing a valid name.`,
            entryPointer,
          );
          continue;
        }
        names.push(entry.name);
        referencedTypes.push({ name: entry.name, pointer: entryPointer });
      }
      return names;
    };

    const roots = {
      query: null as string | null,
      mutation: null as string | null,
      subscription: null as string | null,
    };
    for (const [schemaKey, rootKey] of ROOT_TYPE_KEYS) {
      const value = rawSchema[schemaKey];
      if (value === null || value === undefined) continue;
      const pointer = `${basePointer}/${schemaKey}`;
      const record = asRecord(value);
      if (record === undefined || !nonEmptyString(record.name)) {
        diagnose(
          "malformed-root-type",
          `Introspection ${schemaKey} must be an object with a non-empty name.`,
          pointer,
        );
        continue;
      }
      roots[rootKey] = record.name;
      referencedTypes.push({ name: record.name, pointer });
    }
    inventory.roots = roots;

    inventory.schemaDeclarations = "partial";
    const declaredTypeNames = new Set<string>();
    const seenUserTypeNames = new Set<string>();
    let examined = 0;

    for (let typeIndex = 0; typeIndex < rawSchema.types.length; typeIndex++) {
      const typePointer = `${basePointer}/types/${String(typeIndex)}`;
      const entry = asRecord(rawSchema.types[typeIndex]);
      if (
        entry === undefined ||
        !nonEmptyString(entry.name) ||
        typeof entry.kind !== "string"
      ) {
        diagnose(
          "malformed-type-entry",
          "Introspection type entry must be an object with a non-empty name and kind string.",
          typePointer,
        );
        if (++examined % 128 === 0) yield;
        continue;
      }
      const typeName = entry.name;
      declaredTypeNames.add(typeName);
      if (typeName.startsWith("__")) {
        if (++examined % 128 === 0) yield;
        continue;
      }
      if (seenUserTypeNames.has(typeName)) {
        diagnose(
          "duplicate-type-declaration",
          `Introspection contains a duplicate declaration for type ${typeName}.`,
          typePointer,
        );
      } else {
        seenUserTypeNames.add(typeName);
      }

      const mappedKind = INTROSPECTION_TYPE_KINDS[entry.kind];
      if (mappedKind === undefined) {
        diagnose(
          "unsupported-type-kind",
          `Introspection type ${typeName} uses an unsupported kind.`,
          typePointer,
        );
        if (++examined % 128 === 0) yield;
        continue;
      }

      const interfaces =
        (mappedKind === "object" || mappedKind === "interface") &&
        entry.interfaces !== null &&
        entry.interfaces !== undefined
          ? readNamedRefList(
              entry.interfaces,
              `${typePointer}/interfaces`,
              "malformed-interfaces",
              "Introspection interfaces",
            )
          : [];

      let members: string[] = [];
      if (mappedKind === "union") {
        if (entry.possibleTypes === null || entry.possibleTypes === undefined) {
          diagnose(
            "incomplete-type-definition",
            `Union type ${typeName} is missing possibleTypes.`,
            typePointer,
          );
        } else {
          members = readNamedRefList(
            entry.possibleTypes,
            `${typePointer}/possibleTypes`,
            "malformed-possible-types",
            "Introspection possibleTypes",
          );
        }
      } else if (mappedKind === "enum") {
        if (entry.enumValues === null || entry.enumValues === undefined) {
          diagnose(
            "incomplete-type-definition",
            `Enum type ${typeName} is missing enumValues.`,
            typePointer,
          );
        }
      }

      const source = schemaSource(schemaArtifact, typePointer);
      const typeRow: GraphqlType = {
        type_id: prefixedCanonicalId("graphql_type", source),
        name: typeName,
        kind: mappedKind,
        extension: false,
        interfaces,
        members,
        source,
      };
      inventory.retain(inventory.types, typeRow);

      if (mappedKind === "object" || mappedKind === "interface") {
        if (entry.fields === null || entry.fields === undefined) {
          diagnose(
            "incomplete-type-definition",
            `Type ${typeName} is missing fields.`,
            typePointer,
          );
        } else if (!Array.isArray(entry.fields)) {
          diagnose(
            "malformed-fields-array",
            `Introspection fields for type ${typeName} must be an array.`,
            `${typePointer}/fields`,
          );
        } else {
          for (
            let fieldIndex = 0;
            fieldIndex < entry.fields.length;
            fieldIndex++
          ) {
            const fieldPointer = `${typePointer}/fields/${String(fieldIndex)}`;
            const field = asRecord(entry.fields[fieldIndex]);
            if (field === undefined || !nonEmptyString(field.name)) {
              diagnose(
                "malformed-field-entry",
                "Introspection field entry must be an object with a non-empty name.",
                fieldPointer,
              );
              if (++examined % 128 === 0) yield;
              continue;
            }
            const fieldTypePointer = `${fieldPointer}/type`;
            const decoded = decodeTypeRef(field.type, fieldTypePointer);
            if (!decoded.truncated) {
              referencedTypes.push({
                name: decoded.namedType,
                pointer: fieldTypePointer,
              });
            }
            const location = schemaSource(schemaArtifact, fieldPointer);
            const fieldKey = `${typeName}.${field.name}`;
            const fieldRow: GraphqlField = {
              field_id: prefixedCanonicalId("graphql_field", location),
              field_key: fieldKey,
              owner_type_id: typeRow.type_id,
              owner_type_name: typeName,
              kind: "output",
              name: field.name,
              type_ref: decoded.typeRef,
              named_type: decoded.namedType,
              source: location,
            };
            inventory.retain(inventory.fields, fieldRow);
            if (
              inventory.ambiguousFieldKeys.has(fieldKey) ||
              inventory.fieldIdsByKey.has(fieldKey)
            ) {
              diagnose(
                "duplicate-field-declaration",
                `Introspection contains a duplicate declaration for field ${fieldKey}.`,
                fieldPointer,
              );
              inventory.fieldIdsByKey.delete(fieldKey);
              inventory.ambiguousFieldKeys.add(fieldKey);
            } else {
              inventory.fieldIdsByKey.set(fieldKey, fieldRow.field_id);
            }

            if (Array.isArray(field.args)) {
              for (let argIndex = 0; argIndex < field.args.length; argIndex++) {
                const argPointer = `${fieldPointer}/args/${String(argIndex)}`;
                const arg = asRecord(field.args[argIndex]);
                if (arg === undefined) {
                  diagnose(
                    "malformed-field-entry",
                    "Introspection argument entry must be an object.",
                    argPointer,
                  );
                  continue;
                }
                const argTypePointer = `${argPointer}/type`;
                const argDecoded = decodeTypeRef(arg.type, argTypePointer);
                if (!argDecoded.truncated) {
                  referencedTypes.push({
                    name: argDecoded.namedType,
                    pointer: argTypePointer,
                  });
                }
              }
            }
            if (++examined % 128 === 0) yield;
          }
        }
      } else if (mappedKind === "input-object") {
        if (entry.inputFields === null || entry.inputFields === undefined) {
          diagnose(
            "incomplete-type-definition",
            `Input object type ${typeName} is missing inputFields.`,
            typePointer,
          );
        } else if (!Array.isArray(entry.inputFields)) {
          diagnose(
            "malformed-fields-array",
            `Introspection inputFields for type ${typeName} must be an array.`,
            `${typePointer}/inputFields`,
          );
        } else {
          for (
            let fieldIndex = 0;
            fieldIndex < entry.inputFields.length;
            fieldIndex++
          ) {
            const fieldPointer = `${typePointer}/inputFields/${String(fieldIndex)}`;
            const field = asRecord(entry.inputFields[fieldIndex]);
            if (field === undefined || !nonEmptyString(field.name)) {
              diagnose(
                "malformed-field-entry",
                "Introspection input field entry must be an object with a non-empty name.",
                fieldPointer,
              );
              if (++examined % 128 === 0) yield;
              continue;
            }
            const fieldTypePointer = `${fieldPointer}/type`;
            const decoded = decodeTypeRef(field.type, fieldTypePointer);
            if (!decoded.truncated) {
              referencedTypes.push({
                name: decoded.namedType,
                pointer: fieldTypePointer,
              });
            }
            const location = schemaSource(schemaArtifact, fieldPointer);
            const fieldRow: GraphqlField = {
              field_id: prefixedCanonicalId("graphql_field", location),
              field_key: `${typeName}.${field.name}`,
              owner_type_id: typeRow.type_id,
              owner_type_name: typeName,
              kind: "input",
              name: field.name,
              type_ref: decoded.typeRef,
              named_type: decoded.namedType,
              source: location,
            };
            inventory.retain(inventory.fields, fieldRow);
            if (++examined % 128 === 0) yield;
          }
        }
      }

      if (++examined % 128 === 0) yield;
    }

    for (let index = 0; index < referencedTypes.length; index++) {
      const reference = referencedTypes[index]!;
      if (
        !declaredTypeNames.has(reference.name) &&
        !BUILTIN_SCALARS.has(reference.name)
      ) {
        diagnose(
          "missing-referenced-type",
          `Referenced type ${reference.name} is not declared in __schema.types.`,
          reference.pointer,
        );
      }
      if (++examined % 128 === 0) yield;
    }

    inventory.schemaDeclarations = knownCoverage(
      !hasPartialDeclaration,
      "schema declaration diagnostics were recorded",
    );

    let model: GraphQLSchema | undefined;
    try {
      const constructed = buildClientSchema({
        __schema: rawSchema as unknown as IntrospectionSchema,
      });
      inventory.schemaModel = "constructed";
      inventory.roots = {
        query: constructed.getQueryType()?.name ?? null,
        mutation: constructed.getMutationType()?.name ?? null,
        subscription: constructed.getSubscriptionType()?.name ?? null,
      };
      model = constructed;
    } catch (cause) {
      if (isHostLimitFailure(cause)) {
        throw measuredHeapConstraint(
          API_CONTRACT_OPERATION,
          "GraphQL schema construction exceeded a runtime representation allowance.",
          {},
          "Select a smaller complete introspection document or free runtime memory before retrying; reply paging does not reduce schema construction work.",
        );
      }
      if (!(cause instanceof Error)) throw cause;
      inventory.diagnostic(
        "schema-model-unavailable",
        "The supplied introspection JSON could not construct a schema model. Declaration occurrences remain available; bindings stay unknown.",
        "schema",
        schemaSource(schemaArtifact, basePointer),
      );
    }
    yield;

    if (operations !== undefined) {
      try {
        const operationDocument = parseGraphqlDocument(
          operations,
          "operations",
        );
        yield* collectGraphqlOperationFacts(
          operationDocument,
          operations,
          inventory,
          model,
        );
      } catch (cause) {
        if (!(cause instanceof GraphqlDocumentRefusal)) throw cause;
        inventory.diagnostic(
          "operations-parse-refused",
          "The operation document was refused by the GraphQL syntax/parser allowance checks; inspect this source location and the documented parser allowances.",
          "operations",
          cause.source,
        );
      }
    }
    return ok(inventory.finish());
  } catch (cause) {
    if (cause instanceof AnalysisError) {
      cause.retainPartialObservation(inventory.finish(true));
      return err(cause);
    }
    throw cause;
  }
}
