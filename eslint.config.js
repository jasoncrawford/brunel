import tseslint from "@typescript-eslint/eslint-plugin";
import tsparser from "@typescript-eslint/parser";
import comments from "@eslint-community/eslint-plugin-eslint-comments";
import noFixedSleeps from "./eslint-rules/no-fixed-sleeps.js";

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
    plugins: {
      ...typedTs.plugins,
      "@eslint-community/eslint-comments": comments,
      brunel: { rules: { "no-fixed-sleeps": noFixedSleeps } },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "no-template-curly-in-string": "error",
      "brunel/no-fixed-sleeps": "error",
      // An exemption must say why, e.g.
      // `// eslint-disable-next-line brunel/no-fixed-sleeps -- spacing timestamps`
      "@eslint-community/eslint-comments/require-description": "error",
    },
  },
];
