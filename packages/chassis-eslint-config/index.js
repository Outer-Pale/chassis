import tseslint from "typescript-eslint";

const rawDb = "query through db.tx from @outer-pale/chassis-db (E06 DB-3)";
const kafkaClient = "only @outer-pale/chassis-events talks to Kafka (M0007, E7-C-12)";

export default tseslint.config(...tseslint.configs.recommended, {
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
    ],
  },
});
