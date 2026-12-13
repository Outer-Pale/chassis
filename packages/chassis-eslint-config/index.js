import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import tseslint from "typescript-eslint";

const rawDb = "query through db.tx from @outer-pale/chassis-db (E06 DB-3)";
const kafkaClient = "only @outer-pale/chassis-events talks to Kafka (M0007, E7-C-12)";

const openfgaSdk = "only @outer-pale/chassis-authz talks to OpenFGA (M0022, C0008 Z-4)";
const writeEntry = "only the permissions service writes relationships (M0022, D-19)";
const roleCheck = "permission decisions go through can(), not roles or scopes (M0022)";
const roleNames = "roles|groups|scopes|realm_access|resource_access";
const boundary = "a service imports only its own source and published packages (ADR 0002, chassis ADR 0003 T-7)";

function packageRoot(file) {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
  }
  return undefined;
}

// Relative imports must stay inside the linted file's own package: static, export-from and import().
const noImportOutsidePackage = {
  meta: { type: "problem", schema: [] },
  create(context) {
    const root = packageRoot(context.filename);
    function check(source) {
      if (!root || source?.type !== "Literal" || typeof source.value !== "string" || !source.value.startsWith(".")) return;
      const target = relative(root, resolve(dirname(context.filename), source.value));
      if (target === ".." || target.startsWith(`..${sep}`) || isAbsolute(target)) context.report({ node: source, message: boundary });
    }
    return {
      ImportDeclaration: (node) => check(node.source),
      ExportNamedDeclaration: (node) => check(node.source),
      ExportAllDeclaration: (node) => check(node.source),
      ImportExpression: (node) => check(node.source),
      "CallExpression[callee.name='require']": (node) => check(node.arguments[0]),
      TSImportEqualsDeclaration: (node) => check(node.moduleReference.expression),
    };
  },
};

function escape(name) {
  return name.replace(/[/.]/g, "\\$&");
}

// no-restricted-imports sees static imports only; these selectors refuse import() and require() of the same names and
// their subpaths, as a string or a template with no substitution.
function dynamicLoads(names, message) {
  const pattern = `/^(${names.map(escape).join("|")})(\\/.*)?$/`;
  return [
    { selector: `ImportExpression[source.value=${pattern}]`, message },
    { selector: `ImportExpression > TemplateLiteral.source[expressions.length=0][quasis.0.value.cooked=${pattern}]`, message },
    { selector: `CallExpression[callee.name='require'][arguments.0.value=${pattern}]`, message },
  ];
}

// The permissions exception is decided from the linted package's own name, and only for the write entry point.
export function chassisConfig({ service } = {}) {
  const writeNames = service === "permissions" ? [] : ["@outer-pale/chassis-authz/write"];
  return tseslint.config(...tseslint.configs.recommended, {
  files: ["**/*.{ts,mts,js,mjs}"],
  plugins: { chassis: { rules: { "no-import-outside-package": noImportOutsidePackage } } },
  rules: {
    "chassis/no-import-outside-package": "error",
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
          ...writeNames.map((name) => ({ name, message: writeEntry })),
        ],
      },
    ],
    "no-restricted-syntax": [
      "error",
      ...dynamicLoads(["pg", "pg-pool", "postgres"], rawDb),
      ...dynamicLoads(["@platformatic/kafka", "kafkajs", "node-rdkafka"], kafkaClient),
      ...dynamicLoads(["@openfga/sdk"], openfgaSdk),
      ...(writeNames.length ? dynamicLoads(writeNames, writeEntry) : []),
      {
        selector: ":matches(MemberExpression[computed=false][property.name='pool'], ObjectPattern > Property[key.name='pool'])",
        message: `db.pool is a raw database path: ${rawDb}`,
      },
      {
        selector: ":matches(Literal[value=/set_config\\(\\s*'chassis\\.tenant_id'/i], TemplateElement[value.raw=/set_config\\(\\s*'chassis\\.tenant_id'/i])",
        message: `setting the tenant by hand is a raw database path: ${rawDb}`,
      },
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
        selector: `ObjectPattern > Property[key.name=/^(${roleNames})$/]`,
        message: roleCheck,
      },
      {
        selector: "CallExpression[callee.property.name='includes'][arguments.0.value=/^(realm-|super-?)?admin(istrator)?s?$/i]",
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
