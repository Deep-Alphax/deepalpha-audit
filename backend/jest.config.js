const path = require('path');

/**
 * `@solana/web3.js` → `rpc-websockets` → `uuid@14`, que é SÓ ESM. Em runtime o
 * Node (22.12+) carrega via require(esm); o Jest (CJS) não. Nos testes, `uuid`
 * aponta para o v8 (CJS) que o próprio web3.js já traz via `jayson` — mesma
 * API `v4`, a única que o rpc-websockets usa.
 */
const web3Dir = path.dirname(require.resolve('@solana/web3.js/package.json'));
const jaysonDir = path.dirname(require.resolve('jayson/package.json', { paths: [web3Dir] }));
const uuidCjs = require.resolve('uuid', { paths: [jaysonDir] });

/** Jest config — testes unitários (ts-jest). */
module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: 'src',
  testRegex: '.*\\.spec\\.ts$',
  transform: { '^.+\\.ts$': 'ts-jest' },
  testEnvironment: 'node',
  moduleNameMapper: { '^src/(.*)$': '<rootDir>/$1', '^uuid$': uuidCjs },
  clearMocks: true,
};
