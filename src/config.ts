import type { CopyOptions, UserConfig } from "tsdown";
import type { Logger } from "./logger.ts";
import type { ManifestModuleFormat, PluginManifest } from "./manifest.ts";
import type { RemoteDebugOptions } from "./reload.ts";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { logger as defaultLogger } from "./logger.ts";
import { assertManifestFields, assertManifestValues, writeManifest } from "./manifest.ts";
import { createReloadHook } from "./reload.ts";

/** One entry: the source file and, optionally, where the bundle is written. */
export interface EntryOptions {
    /**
     * Source file or directory. The extension may be omitted and, for a directory, the
     * `index` file is used; relative paths resolve from the plugin root, not from `srcDir`.
     */
    source: string;
    /**
     * Output path inside the plugin directory.
     * @default "<role>.js", or "<role>.cjs" when `format` is `"cjs"`
     */
    output?: string;
}

/** Source file of one entry; `false` disables it. */
export type EntryOption = string | false | EntryOptions;

export interface CloverntTsdownOptions {
    name: string;
    /** `major.minor.patch` */
    version?: string;
    author?: string;
    description?: string;
    /**
     * Module format written to `clover.json` and used for default output names.
     * @default "esm"
     */
    format?: ManifestModuleFormat;
    /** Extra `clover.json` fields such as `logo`, `passive` or `dependencies`. */
    manifest?: Record<string, unknown>;
    /**
     * Root the entry defaults are resolved against.
     * @default "src"
     */
    srcDir?: string;
    /**
     * Main-process (and headless) entry. An omitted option uses the default source and is
     * skipped when that source is absent; at least one entry must resolve.
     * @default <srcDir>/main
     */
    main?: EntryOption;
    /**
     * Preload entry.
     * @default <srcDir>/preload
     */
    preload?: EntryOption;
    /**
     * Renderer entry.
     * @default <srcDir>/renderer
     */
    renderer?: EntryOption;
    /**
     * Output root, cleaned before the first build. The `DIST_DIR` environment variable
     * overrides it; when neither is set, `<cwd>/dist` is used.
     * @default "<cwd>/dist"
     */
    outDir?: string;
    /**
     * Remote debug connection used in watch mode. After each rebuild the preset calls
     * `plugins.reload`, so CloverNT reloads the plugin without a manual step.
     * Hot reload is skipped when `token` is omitted.
     */
    remoteDebug?: RemoteDebugOptions;
    /**
     * Sink for the preset's own log lines.
     * @default the shared `[CloverNT]` logger
     */
    logger?: Logger;
}

type Role = "main" | "preload" | "renderer";

interface RoleSpec {
    role: Role;
    /** Manifest field holding the output path. */
    key: "entry" | "preloadEntry" | "rendererEntry";
    /** Source path relative to `srcDir` used when the option is omitted. */
    defaultSource: string;
}

const ROLES: readonly RoleSpec[] = [
    { role: "main", key: "entry", defaultSource: "main" },
    { role: "preload", key: "preloadEntry", defaultSource: "preload" },
    { role: "renderer", key: "rendererEntry", defaultSource: "renderer" },
];

/** Source extensions probed for a bare path, in order of preference. */
const SOURCE_EXTENSIONS = [
    ".ts",
    ".mts",
    ".cts",
    ".js",
    ".mjs",
    ".cjs",
];

/** Output extensions the host can detect the module format from. */
const OUTPUT_EXTENSIONS = [".js", ".mjs", ".cjs"];

/** Modules the preload sandbox exposes to `require`. */
const SANDBOX_BUILTINS: (string | RegExp)[] = [
    "electron",
    "events",
    "timers",
    "url",
    "util",
];

/** Resolved by the host at load time, so they must survive the bundle as imports. */
const HOST_MODULES: (string | RegExp)[] = ["@clovernt/sdk", /^@clovernt\/sdk\//, /^clover:/];

/** Builtins the host exposes as `clover:<name>` modules. */
const CLOVER_BUILTINS = [
    "bridge",
    "core",
    "events",
    "nt",
    "packet",
    "renderer",
    "settings",
    "storage",
];

/**
 * Maps `clover:<name>` to the SDK file behind it. Only the renderer bundle needs this: the
 * host resolves those specifiers for ESM renderer entries, but a CJS renderer entry is run as
 * a plain IIFE, where a leftover `import "clover:renderer"` would be unresolvable. Preload and
 * main bundles leave them to the host, which resolves them case by case.
 */
function resolveCloverBuiltins(): Record<string, string> {
    const require = createRequire(import.meta.url);
    const alias: Record<string, string> = {};
    const files: Record<string, string> = { settings: "settings" };
    for (const name of CLOVER_BUILTINS) {
        files[name] ??= `builtins/${name}`;
    }

    let sdkDir: string | undefined;
    try {
        const root = require.resolve("@clovernt/sdk");
        sdkDir = path.dirname(root);
        alias["@clovernt/sdk"] = root;
    }
    catch {
        return alias;
    }

    for (const [name, relative] of Object.entries(files)) {
        try {
            alias[`clover:${name}`] = require.resolve(`./${relative}`, {
                paths: [sdkDir],
            });
        }
        catch {
            // Not in this SDK build; the host's import map could still cover an ESM entry.
        }
    }
    return alias;
}

interface EntrySpec {
    role: Role;
    key: RoleSpec["key"];
    source: string;
    /** Path relative to the plugin root, written to the manifest. */
    output: string;
    format: ManifestModuleFormat;
}

/** Format is fixed by the output extension; a bare `.js` falls back to the configured format. */
function resolveFormat(output: string, fallback: ManifestModuleFormat): ManifestModuleFormat {
    const ext = path.extname(output).toLowerCase();
    if (ext === ".mjs") {
        return "esm";
    }
    if (ext === ".cjs") {
        return "cjs";
    }
    return fallback;
}

/** Global name of the renderer IIFE; non-identifier characters are dropped. */
function globalName(name: string): string {
    return name.replace(/[^\w$]/gu, "") || "CloverPlugin";
}

/** The output path is relative to the plugin root and cannot escape it. */
function assertOutput(role: Role, output: string): void {
    if (path.isAbsolute(output) || output.split(/[\\/]/u).includes("..")) {
        throw new Error(`[CloverNT] ${role} output must be a relative path inside the plugin directory: ${output}`);
    }
    if (!OUTPUT_EXTENSIONS.includes(path.extname(output).toLowerCase())) {
        throw new Error(`[CloverNT] ${role} output must end with ${OUTPUT_EXTENSIONS.join(", ")}: ${output}`);
    }
}

/**
 * Resolves a source path that may omit its extension or its file name. At each level the
 * exact path is tried first, then the known extensions, then the same path as a directory
 * holding `index`; so `src/main`, `src/main.ts`, `src/main/index.ts` and `src/main/index`
 * all resolve, and the shallower match wins.
 */
function probeSource(base: string): string | undefined {
    const isFile = (candidate: string): boolean => fs.existsSync(candidate) && fs.statSync(candidate).isFile();
    const isDirectory = (candidate: string): boolean => fs.existsSync(candidate) && fs.statSync(candidate).isDirectory();

    if (isFile(base)) {
        return base;
    }
    for (const ext of SOURCE_EXTENSIONS) {
        const candidate = `${base}${ext}`;
        if (isFile(candidate)) {
            return candidate;
        }
    }
    if (!isDirectory(base)) {
        return undefined;
    }
    return probeSource(path.join(base, "index"));
}

/**
 * Resolves one entry option. An explicit `false` disables the entry; an omitted option falls
 * back to `srcDir/<defaultSource>` and is skipped when that file is absent, so the plugin
 * shape follows the source tree. An explicit option that does not resolve throws.
 */
function resolveEntry(
    { role, key, defaultSource }: RoleSpec,
    option: EntryOption | undefined,
    format: ManifestModuleFormat,
    srcDir: string,
): EntrySpec | undefined {
    if (option === false) {
        return undefined;
    }

    const requested = option === undefined
        ? path.join(srcDir, defaultSource)
        : typeof option === "string"
            ? option
            : option.source;
    const source = probeSource(requested);
    if (source === undefined) {
        if (option === undefined) {
            return undefined;
        }
        throw new Error(`[CloverNT] ${role} entry not found: ${requested} (tried ${SOURCE_EXTENSIONS.join(", ")})`);
    }

    const explicit = typeof option === "object"
        ? option.output
        : undefined;
    const defaultExtension = format === "cjs"
        ? ".cjs"
        : ".js";
    const output = explicit ?? `${role}${defaultExtension}`;
    assertOutput(role, output);

    return {
        role,
        key,
        source,
        output,
        format: resolveFormat(output, format),
    };
}

/**
 * Expands the plugin options into the tsdown configs CloverNT expects and generates the
 * `clover.json` that points at their output.
 *
 * @example
 * import { defineConfig } from "@clovernt/tsdown";
 * export default defineConfig({ name: "MyPlugin" });
 */
export function defineConfig(options: CloverntTsdownOptions): UserConfig[] {
    const {
        name,
        format = "esm",
        manifest: extraManifest,
        srcDir = "src",
        outDir: configuredOutDir,
        logger = defaultLogger,
    } = options;

    if (typeof name !== "string" || name === "") {
        throw new Error("[CloverNT] name is required.");
    }
    // `DIST_DIR` wins over `outDir`; with neither set, fall back to `<cwd>/dist`.
    const envOutDir = process.env.DIST_DIR;
    const outDirParent = envOutDir !== undefined && envOutDir !== ""
        ? envOutDir
        : configuredOutDir ?? path.join(process.cwd(), "dist");
    const outDir = path.join(outDirParent, name);

    assertManifestFields(extraManifest);

    const specs: EntrySpec[] = [];
    for (const roleSpec of ROLES) {
        const spec = resolveEntry(roleSpec, options[roleSpec.role], format, srcDir);
        if (spec !== undefined) {
            specs.push(spec);
        }
    }
    if (specs.length === 0) {
        throw new Error(`[CloverNT] Nothing to build: enable at least one of main, preload or renderer (nothing found under ${srcDir}).`);
    }

    const manifest: PluginManifest = {
        name,
        type: "js",
        version: options.version,
        author: options.author,
        description: options.description,
        format,
        ...extraManifest,
    };
    for (const spec of specs) {
        manifest[spec.key] = spec.output;
    }
    assertManifestValues(manifest);

    const manifestPath = path.join(outDir, "clover.json");
    logger.info(`manifest: ${manifestPath}`);

    const reloadState = { warned: false };
    const reloadHook = (): ReturnType<typeof createReloadHook> => createReloadHook({
        remoteDebug: options.remoteDebug,
        plugin: name,
        logger,
        state: reloadState,
    });

    const configs = specs.map((spec, index): UserConfig => {
        const entryName = path.basename(spec.output, path.extname(spec.output));
        const dir = path.join(outDir, path.dirname(spec.output));
        const reload = reloadHook();
        const shared: UserConfig = {
            entry: { [entryName]: spec.source },
            outDir: dir,
            // Write exactly the file the manifest points at; tsdown would otherwise add
            // format suffixes (`.iife`, `.mjs`) and hashes.
            outputOptions: {
                entryFileNames: path.basename(spec.output),
            },
            minify: true,
            sourcemap: false,
            dts: false,
            // tsdown runs the clean once for the whole config array, before any build writes.
            clean: [outDir],
            // One config writes the manifest; `clean` has already removed the old copy by then.
            onSuccess: (result) => {
                if (index === 0) {
                    writeManifest(manifestPath, manifest);
                }
                reload(result);
            },
        };

        logger.info(`${spec.role}: ${spec.source} -> ${path.join(dir, path.basename(spec.output))} (${spec.format})`);

        if (spec.role === "renderer") {
            const define = {
                "process.env.NODE_ENV": JSON.stringify("production"),
            };
            if (spec.format === "cjs") {
                // A CJS renderer entry is eval'd as a plain IIFE in the main world, so it has
                // no module scope and `clover:*` must be bundled. The clover: settings path is
                // kept on purpose: it resolves to a lazy `@clovernt/sdk` import, which the host
                // import map provides, and it is still the documented SDK surface.
                return {
                    ...shared,
                    format: "iife",
                    globalName: globalName(name),
                    platform: "browser",
                    target: "es2024",
                    alias: resolveCloverBuiltins(),
                    define,
                };
            }
            return {
                ...shared,
                format: "esm",
                platform: "browser",
                // The import map maps these to `clover://sdk/...`; bundling them would break it.
                deps: { neverBundle: HOST_MODULES },
                // A bare `clover:renderer` becomes `@clovernt/sdk/builtins/renderer`, which is
                // in the import map: the host only maps `@clovernt/sdk`, `clover:core` and
                // `clover:renderer`.
                alias: resolveCloverBuiltins(),
                // Chromium 144 is native ESM, so leave top-level await and other new syntax alone.
                target: "esnext",
                define,
            };
        }

        // Preload may only `require` the sandbox builtins; main runs in the full Electron process.
        const neverBundle = spec.role === "preload"
            ? SANDBOX_BUILTINS.concat(HOST_MODULES)
            : HOST_MODULES.concat("electron");

        return {
            ...shared,
            format: spec.format,
            platform: "node",
            target: "node24",
            // The host provides Electron, the SDK and the `clover:` builtins at load time.
            deps: { neverBundle },
            // CloverNT loads CJS entries with `require`, so the deprecation notice is noise here.
            checks: { legacyCjs: false },
        };
    });

    // Static files are copied by one config only; tsdown runs `copy` after every build of it.
    if (fs.existsSync("assets")) {
        const copy: CopyOptions = [
            { from: "assets", to: outDir },
        ];
        configs[0].copy = copy;
    }

    return configs;
}
