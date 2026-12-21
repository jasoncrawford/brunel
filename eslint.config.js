import tseslint from "@typescript-eslint/eslint-plugin";
import tsparser from "@typescript-eslint/parser";

const typedTs = {
  languageOptions: {
    parser: tsparser,
    parserOptions: {
      project: "./tsconfig.json",
    },
  },
  plugins: { "@typescript-eslint": tseslint },
};

export default [
  {
    files: ["src/**/*.ts"],
    ...typedTs,
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-explicit-any": "warn",
      "no-template-curly-in-string": "error",
    },
  },
  {
    // Tests use a relaxed rule set: `any` is common (and harmless) in mocks.
    files: ["tests/**/*.ts"],
    ...typedTs,
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "no-template-curly-in-string": "error",
    },
  },
];
