# TypeScript Definition Parser for Term

Fetches upstream TypeScript standard library (`lib.*.d.ts`: ES5 through ES2025/ESNext, DOM, WebGPU, Streams, Fetch, WebWorker, ScriptHost) and `@types/node` definitions from the npm registry, parses them with the official TypeScript Compiler API, and emits Term 3.8 `.term` platform bindings.

## Pipeline

1. **Fetch upstream `.d.ts` files** into `sources/typescript/` and `sources/node/` and record exact package versions in `sources/manifest.json`:

   ```bash
   node fetch.mjs
   ```

   Pass `--offline` together with `--typescript-lib <dir>` and `--types-node <dir>` (or `TYPESCRIPT_LIB_DIR` / `TYPES_NODE_DIR`) to copy definitions from a local installation without network access.

2. **Generate Term 3.8 `.term` bindings** using the TypeScript Compiler API (`emit-term.mjs` + `generate.mjs`):

   ```bash
   node generate.mjs --out ./out
   ```

   Options:
   - `--sources <dir>`: directory containing `typescript/` and `node/` `.d.ts` sources (default `./sources`).
   - `--out <dir>`: output directory for generated `javascript/`, `browser/`, and `node/` `.term` trees (default `./out`).
   - `--typescript <path>`: optional path to a `typescript` package directory or `typescript.js` entry point (also configurable via `TYPESCRIPT_PATH`).
   - `--stale-manifest <file>`: optional path to write a sorted list of pre-existing `.term` files under `javascript/`, `browser/`, and `node/` that were not regenerated.

## Output Layout

- `javascript/<es-module>/<symbol>.term`, `javascript/<es-module>.term`, `javascript.term`
- `browser/<dom|dom-iterable|webworker|scripthost>/<symbol>.term`, `browser/<submod>.term`, `browser.term`
- `node/<module>/<symbol>.term`, `node/<module>.term`, `node.term`

## Term 3.8 Conventions

- Uses single-quoted host names (`'...'`) with escaped `'`, `\`, `{`, and `}`.
- Merges split TypeScript declarations (`interface`, `class`, and constructor companions) into one `form` per symbol.
- Uses `head` for generic type parameters, `base` for inheritance, `like` before `name` on `link` fields, `need false` for optional fields and parameters, `mark rest` for rest parameters, and `mark async` with unwrapped return types for `Promise<T>` methods and functions.
- Maps primitive and container types directly to Term types (`string` -> `text`, `boolean` -> `boolean`, `number` -> `float`, `bigint` -> `number`, `void`/`undefined` -> `void`, `any` -> `dynamic`, `unknown`/`object` -> `unknown`, arrays -> `list`, maps/records -> `hash`, nullables -> `maybe`).
