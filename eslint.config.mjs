import coreWebVitals from "eslint-config-next/core-web-vitals";
import typescript from "eslint-config-next/typescript";

const eslintConfig = [
  // Project-installed pi packages (git-ignored) are third-party code.
  // extensions/agy (formerly pi-agy-acp) keeps its own conventions: `npm run typecheck:agy`, `npm run test:agy`.
  { ignores: [".pi/**", "extensions/agy/**", ".claude/**"] },
  ...coreWebVitals,
  ...typescript,
  {
    rules: {
      "react-hooks/immutability": "off",
      // React Compiler diagnostic (react-hooks 7.1); the compiler is not enabled.
      "react-hooks/preserve-manual-memoization": "off",
      "react-hooks/refs": "off",
      "react-hooks/set-state-in-effect": "off",
    },
  },
  {
    // Await inside try / catch / finally so the promise settles before leaving the block (#1914).
    files: ["**/*.ts", "**/*.tsx"],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: { "@typescript-eslint/return-await": ["error", "in-try-catch"] },
  },
];

export default eslintConfig;
