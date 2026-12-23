import nextJest from "next/jest.js";

const createJestConfig = nextJest({
  dir: "./",
});

const customJestConfig = {
  setupFilesAfterEnv: ["<rootDir>/jest.setup.ts"],
  testEnvironment: "jest-environment-node",
  testPathIgnorePatterns: ["<rootDir>/.next/", "<rootDir>/node_modules/", "<rootDir>/packages/web-search/"],
  forceExit: true,
  moduleNameMapper: {
    "^@/(.*)$": "<rootDir>/$1",
    "^eventsource-parser/stream$": "<rootDir>/__tests__/mocks/eventsourceParserStream.ts",
    "^next-auth/jwt$": "<rootDir>/__tests__/helpers/nextAuthJwt.ts",
    "^@auth/core/errors$": "<rootDir>/__tests__/helpers/authCoreErrors.ts",
    "^@youtube-core/(.*)$": "<rootDir>/packages/youtube-learning-path/src/core/$1",
  },
  testMatch: [
    "<rootDir>/**/*.test.ts",
    "<rootDir>/**/*.test.tsx",
    "<rootDir>/__tests__/**/*.test.ts",
    "<rootDir>/__tests__/**/*.test.tsx",
  ],
  coverageThreshold: {
    global: {
      branches: 30,
      functions: 30,
      lines: 30,
      statements: 30,
    },
  },
  collectCoverageFrom: [
    "lib/**/*.ts",
    "app/api/**/*.ts",
    "!lib/**/*.test.ts",
    "!lib/models/index.ts",
    "!**/node_modules/**",
  ],
};

const resolveJestConfig = createJestConfig(customJestConfig);
async function jestConfig() {
  const config = await resolveJestConfig();
  // mongodb is transformed because driver 7 loads "os" with a dynamic import(),
  // which Jest's VM cannot run unless it is compiled to require().
  config.transformIgnorePatterns = [
    "/node_modules/(?!(react-markdown|estree-[^/]+|remark-[^/]+|rehype-[^/]+|mdast-[^/]+|hast-[^/]+|unist-[^/]+|micromark[^/]*|unified|vfile[^/]*|bail|trough|zwitch|devlop|is-plain-obj|extend|property-information|space-separated-tokens|comma-separated-tokens|decode-named-character-reference|character-entities[^/]*|html-url-attributes|inline-style-parser|style-to-[^/]+|trim-lines|longest-streak|markdown-table|ccount|escape-string-regexp|stringify-entities|mongodb)/)",
    "^.+\\.module\\.(css|sass|scss)$",
  ];
  return config;
}

export default jestConfig;
