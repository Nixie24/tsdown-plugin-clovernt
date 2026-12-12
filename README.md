# @clovernt/tsdown

tsdown preset for CloverNT JavaScript plugins. `defineConfig` expands plugin metadata into one tsdown config per entry, writes the `clover.json` manifest the host expects, and reloads the plugin through CloverNT's remote debug service after each rebuild in watch mode.

## Install

```bash
pnpm add -D @clovernt/tsdown tsdown
```

`tsdown` is a peer dependency and must be installed by the plugin project. Node `^22.18 || ^24.11 || >=26` is required (the same range tsdown needs). The published package contains the bundled ESM build and its type declarations under `dist/`.

## Usage

```ts
import { defineConfig } from "@clovernt/tsdown";

export default defineConfig({
    name: "MyPlugin",
    version: "0.1.0",
    author: "Nix24",
    outDir: "/path/to/CloverNT/plugins",
    description: "CloverNT JavaScript plugin template",
    remoteDebug: {
        token: "1145141919810crazythursdayvme50",
    },
});
```

`pnpm dev` runs `tsdown -w`; `pnpm build` runs `tsdown` once and cleans `dist` first.

## Options

```ts
interface CloverntTsdownOptions {
    name: string; // required, must match the plugin directory name
    version?: string; // major.minor.patch
    author?: string;
    description?: string;
    /** @default "esm" */
    format?: "esm" | "cjs";
    manifest?: Record<string, unknown>; // extra manifest fields
    /** @default "src" */
    srcDir?: string;
    /** @default <srcDir>/main */
    main?: string | false | { source: string; output?: string };
    /** @default <srcDir>/preload */
    preload?: string | false | { source: string; output?: string };
    /** @default <srcDir>/renderer */
    renderer?: string | false | { source: string; output?: string };
    /** Parent of the `outDir/<name>` output directory. `DIST_DIR` overrides it. @default "<cwd>/dist" */
    outDir?: string;
    /** watch-mode hot reload; disabled without `token` */
    remoteDebug?: {
        /** @default "ws://127.0.0.1:19850" */
        url?: string;
        /** Access token from CloverNT's remote debug settings */
        token?: string;
    };
    /** @default the shared [CloverNT] logger */
    logger?: Logger;
}
```

## Entries

| Option     | Manifest field  | Runs in                                               |
| ---------- | --------------- | ----------------------------------------------------- |
| `main`     | `entry`         | Electron main process (also used by headless plugins) |
| `preload`  | `preloadEntry`  | Preload isolated world of every trusted frame         |
| `renderer` | `rendererEntry` | Main world of every trusted top frame                 |

- With no option set, the preset looks for `<srcDir>/main`, `<srcDir>/preload` and `<srcDir>/renderer` and skips any entry it cannot find
- Each entry resolves as "exact path → append each of `.ts`, `.js`, `.mts`, `.mjs`, `.cts`, `.cjs` in turn → treat as a directory and look for `index`", moving to the next step only when the current one misses
- An explicit path that does not exist is a hard error; `false` force-disables the entry; when no entry resolves, the build fails with `Nothing to build ...`
- Without `output` the file is `<role>.js`, or `<role>.cjs` when `format` is `cjs`; an explicit `output` is relative to the plugin root

## Module format

- `.mjs` → ESM, `.cjs` → CJS, `.js` → the configured `format` (default `esm`)
- main / preload: `platform: node`, `target: node24`; `electron`, `@clovernt/sdk` and `clover:*` stay external
- renderer ESM: `platform: browser`, `target: esnext`; `@clovernt/sdk` and `clover:*` stay external and go through the host import map
- renderer CJS: bundled as an IIFE with `globalName` taken from `name`; `clover:*` is inlined and the SDK runtime is replaced with a proxy over `globalThis.clovernt`

## Watch mode and hot reload

`tsdown -w` rebuilds only the edited entry. After each successful rebuild the preset connects to CloverNT's remote debug WebSocket and calls the JSON-RPC method `plugins.reload` with `{ "name": "<name>" }`:

- The endpoint and token come from `remoteDebug`, copied from CloverNT → 开发者选项 → 远程调试 (stored in `remote-debug.json`). `url` defaults to `ws://127.0.0.1:19850`, and the token is passed as `?token=`, which the service accepts for CLI clients
- Debounced to 100 ms, so an edit that rebuilds several entries sends one request; the initial build sends nothing
- Without a token, `[CloverNT] Hot reload is unavailable ...` is printed once and the plugin must be reloaded by hand
- Connection failures, a missing response after 5 s and rejected reloads are logged as warnings; they never interrupt the watcher

Keep the token out of version control; read it from the environment instead:

```ts
export default defineConfig({
    name: "MyPlugin",
    remoteDebug: {
        token: process.env.CLOVERNT_DEBUG_TOKEN,
    },
});
```

## Manifest

The manifest is written to `outDir/<name>/clover.json` after a successful build, and that directory is emptied by tsdown's `clean` once at startup, not during watch. Entry fields are relative to the manifest, so the plugin directory the host loads must be `outDir/<name>`. `manifest` must not contain `name`, `type`, `format`, `entry`, `preloadEntry` or `rendererEntry`; those are derived from the build and setting them is an error.

## Output directory

`outDir` is the parent of the plugin directory, so the build writes to `<outDir>/<name>`. The value is resolved in this order:

1. `DIST_DIR` environment variable
2. `outDir` option
3. `<cwd>/dist`

`DIST_DIR` lets CI redirect the output without editing `tsdown.config.ts`:

```bash
DIST_DIR=dist pnpm build   # writes dist/<name>, even when outDir points at the plugin folder
```

## Development

```bash
export PATH="$HOME/.local/share/pnpm/bin:$PATH"
pnpm install
pnpm typecheck
pnpm lint
pnpm build
```

`pnpm build` bundles `src/index.ts` into `dist/index.js` and `dist/index.d.ts`; `prepack` runs it automatically before publishing.

All log lines are prefixed with `[CloverNT]`. Sources live in `src/`: `config.ts` expands the entries and generates the manifest, `manifest.ts` validates and writes it, `reload.ts` calls `plugins.reload`, `logger.ts` writes output.
