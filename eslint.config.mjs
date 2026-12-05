import coreWebVitals from "eslint-config-next/core-web-vitals";
import typescript from "eslint-config-next/typescript";

const eslintConfig = [
  // Project-installed pi packages (git-ignored) are third-party code.
  // extensions/agy (formerly pi-agy-acp) keeps its own conventions: `npm run typecheck:agy`, `npm run test:agy`.
  { ignores: [".pi/**", "extensions/agy/**", ".claude/**", "test-results/**"] },
  ...coreWebVitals,
  ...typescript,
  {
    rules: {
      // shortcut: react-hooks 7.x compiler/HIR rules run a full Babel pass per file (~79% of lint time)
      // while React Compiler is not enabled; turning them off loses static-components/purity/set-state-in-render
      // diagnostics, keeping classic rules-of-hooks and exhaustive-deps. Re-enable if React Compiler is adopted.
      "react-hooks/config": "off",
      "react-hooks/error-boundaries": "off",
      "react-hooks/gating": "off",
      "react-hooks/globals": "off",
      "react-hooks/immutability": "off",
      "react-hooks/incompatible-library": "off",
      "react-hooks/preserve-manual-memoization": "off",
      "react-hooks/purity": "off",
      "react-hooks/refs": "off",
      "react-hooks/set-state-in-effect": "off",
      "react-hooks/set-state-in-render": "off",
      "react-hooks/static-components": "off",
      "react-hooks/unsupported-syntax": "off",
      "react-hooks/use-memo": "off",
    },
  },
  {
    // Await inside try / catch / finally so the promise settles before leaving the block (#1914).
    files: ["**/*.ts", "**/*.tsx"],
    languageOptions: { parserOptions: { project: "./tsconfig.json", tsconfigRootDir: import.meta.dirname } },
    rules: { "@typescript-eslint/return-await": ["error", "in-try-catch"] },
  },
];

export default eslintConfig;
