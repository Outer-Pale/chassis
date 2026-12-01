import { readFileSync } from "node:fs";
import { join } from "node:path";
import tseslint from "typescript-eslint";

const rawDb = "query through db.tx from @outer-pale/chassis-db (E06 DB-3)";
const kafkaClient = "only @outer-pale/chassis-events talks to Kafka (M0007, E7-C-12)";

const openfgaSdk = "only @outer-pale/chassis-authz talks to OpenFGA (M0022, C0008 Z-4)";
const writeEntry = "only the permissions service writes relationships (M0022, D-19)";
const roleCheck = "permission decisions go through can(), not roles or scopes (M0022)";
const roleNames = "roles|groups|scopes|realm_access|resource_access";

// The permissions exception is decided from the linted package's own name, and only for the write entry point.
export function chassisConfig({ service } = {}) {
  return tseslint.config(...tseslint.configs.recommended, {
  files: ["**/*.{ts,mts,js,mjs}"],
  rules: {
    "no-restricted-imports": [
      "error",
      {
        paths: [
          ...["pg", "pg-pool", "postgres"].map((name) => ({
            name,
            message: rawDb,
          })),
          ...["@platformatic/kafka", "kafkajs", "node-rdkafka"].map((name) => ({
            name,
            message: kafkaClient,
          })),
          { name: "@openfga/sdk", message: openfgaSdk },
          ...(service === "permissions"
            ? []
            : [{ name: "@outer-pale/chassis-authz/write", message: writeEntry }]),
        ],
      },
    ],
    "no-restricted-syntax": [
      "error",
      {
        selector: "NewExpression[callee.name='Pool']",
        message: `new Pool is a raw database path: ${rawDb}`,
      },
      {
        selector:
          "CallExpression[callee.object.name='sql'][callee.property.name='raw']",
        message: `sql.raw is a raw database path: ${rawDb}`,
      },
      {
        selector: `MemberExpression[computed=false][property.name=/^(${roleNames})$/]`,
        message: roleCheck,
      },
      {
        selector: `MemberExpression[computed=true][property.value=/^(${roleNames})$/]`,
        message: roleCheck,
      },
      {
        selector: "CallExpression[callee.property.name='includes'][arguments.0.value='admin']",
        message: roleCheck,
      },
    ],
  },
});
}

function packageName() {
  try {
    return JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")).name;
  } catch {
    return undefined;
  }
}

export default chassisConfig({ service: packageName() });
