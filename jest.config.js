module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/tests'],
  testMatch: ['**/*.test.ts'],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: 'tsconfig.json' }],
    'node_modules[\\\\/](?:light-my-request[\\\\/]node_modules[\\\\/])?cookie[\\\\/]dist[\\\\/]index\\.js$': [
      'ts-jest',
      { tsconfig: { allowJs: true, module: 'commonjs', target: 'ES2022', esModuleInterop: true } },
    ],
  },
  transformIgnorePatterns: ['node_modules[\\\\/](?!.*cookie)'],
  moduleFileExtensions: ['ts', 'js', 'json', 'node'],
  verbose: true,
};
