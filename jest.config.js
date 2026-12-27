export default {
  preset: 'ts-jest/presets/default-esm',
  testEnvironment: 'node',
  // Restart the worker after every test file: tree-sitter is a native addon and
  // returns broken trees when loaded into a second Jest context in one process.
  workerIdleMemoryLimit: '1MB',
  roots: ['<rootDir>/tests'],
  testMatch: ['**/?(*.)+(spec|test).ts'],
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1'
  },
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      {
        useESM: true,
        tsconfig: 'tsconfig.json'
      }
    ]
  },
  collectCoverageFrom: ['src/**/*.ts', '!src/**/*.d.ts', '!src/index.ts'],
  coverageThreshold: {
    global: {
      branches: 55,
      functions: 55,
      lines: 55,
      statements: 55
    }
  }
};
