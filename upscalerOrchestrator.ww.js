/**
 * upscalerOrchestrator.ww.js
 *
 * CLASSIC (non-module) Web Worker that orchestrates UpscalerJS.
 * Version 0.1.0 (see VERSION; returned as orchestratorVersion by setup and probe)
 *
 * Built with the assistance of Claude (Anthropic, Claude Opus 5.5, via the Claude app
 * and Claude Code) — https://claude.ai
 *
 *   const worker = new Worker('upscalerOrchestrator.ww.js'); // NOT { type: 'module' }
 *
 * ── Protocol ────────────────────────────────────────────────────────────────
 * Request:   { action: 'setup' | 'render' | 'probe' | 'cancel', requestId?: any, ...params }
 * Response:  { action, requestId, status: 'success' | 'error', ...payload }
 *            on error: { ..., status: 'error', error: { code, message, details? } }
 *
 * ── action = 'setup' ────────────────────────────────────────────────────────
 * Optional: a render runs the setup by itself when needed. Use it to preload the
 * libraries/models or to change the configuration.
 *
 * Loading params (used only by the first successful setup, ignored afterwards):
 *   upscalerUrl    : string | string[]   local path(s) of upscaler.min.js (UMD)
 *   tfjsUrl        : string | string[]   local path(s) of tf.min.js
 *                                         (ignored if `tf` is already present in the worker)
 *   useCdnFallback : boolean (default true) try the CDNs after the given paths
 *   upscalerVersion: string (default '1.0.0-beta.19') npm version/range/tag for the CDNs
 *   tfjsVersion    : string (default '4.11.0')        npm version/range/tag for the CDNs
 *                    Versions apply only to CDN URLs, not to local paths.
 * Configuration params (applied by every setup; omitted = unchanged):
 *   log            : boolean (default false) log every received/sent message to the console,
 *                    images replaced by a short description
 *   stopWhenFails  : boolean (default true) stop the render at the first failed operation;
 *                    with false the failed operation is skipped. Can be overridden per render.
 *   autoConfig     : boolean (default false) renders fill missing patchSize/padding from the
 *                    probe benchmarks and apply the estimated output limit. Overridable per render.
 *   maxOutputPixels: positive integer | null (default null = no limit) explicit output limit,
 *                    always applied. Overridable per render.
 *   targetTileMs   : positive number (default 100) target time per tile for recommendations
 *   persistProbe   : boolean (default true) keep the probe report in IndexedDB across sessions
 * Preload (processed by every setup):
 *   preloadModels  : array of model names | { model, modelVersion } | { urls, global }
 *                    models (script + weights) loaded and cached before answering
 *
 * Relative paths are resolved against the worker URL.
 * UpscalerJS (UMD) requires TensorFlow.js as the global `tf`: it is loaded first.
 *
 * Success response:
 *   { status: 'success', orchestratorVersion, alreadyLoaded, sources, availableModels,
 *     config, loadedModels,
 *     preload?: { loaded: [names], failed: [{ model, error }] },
 *     cancelGranularity, requestedVersions, tfVersion, failedAttempts }
 *     (last three only when loading now)
 *   cancelGranularity: 'tile' | 'operation', how soon a running render stops on 'cancel'
 *   A partially failed preload does not fail the setup.
 *
 * ── action = 'render' ───────────────────────────────────────────────────────
 * A render can be sent right after creating the worker, without a prior 'setup':
 * the setup runs transparently first (see `setup` below and the 'setup' phase message).
 * A render waits for the libraries and for the models it uses, including models still
 * being preloaded (never downloaded twice).
 *
 * Params:
 *   image       (required) ImageBitmap (recommended, transferable) | ImageData
 *               | Blob/File | string (URL or data URL, downloaded with fetch: CORS needed if cross-origin)
 *   operations  (required) non-empty array, executed in order. Each item:
 *               {
 *                 model:        string registered name (default 'ESRGANSlim2x'), see MODEL_REGISTRY;
 *                               also accepts the 'UpscalerJS' prefix and the 'default' alias
 *                               | { urls: string|string[], global: string }  custom UMD model
 *                 modelVersion: string npm version for the CDNs (default from the registry)
 *                 patchSize:    integer > 0 | null to disable tiling (default 64)
 *                 padding:      integer >= 0, < patchSize/2 (default 4)
 *               }
 *   outputFormat   'dataURL' (default, assignable to img.src) | 'blob'
 *   outputType     MIME type of the final image (default 'image/png')
 *   outputQuality  0..1 for image/jpeg and image/webp (optional)
 *   reportProgress boolean (default false): send intermediate messages with status 'progress'
 *                  and phase 'render'
 *   stopWhenFails  boolean (optional): overrides the setup configuration for this render
 *   autoConfig     boolean (optional): overrides the setup configuration for this render
 *   maxOutputPixels positive integer | null (optional): limit for this render; null disables
 *                  any limit (explicit or estimated)
 *   setup          object (optional): same params as action 'setup', used only if the
 *                  setup has not been done yet; ignored otherwise
 *
 * Success response:
 *   { status: 'success', image: string | Blob, width, height, mimeType, bytes,
 *     steps: [{ index, model, status: 'done' | 'failed', inputSize, outputSize?, error?, ms }],
 *     failedSteps, partial, autoConfig?, outputLimit?, setupMs, totalMs }
 *   steps[] also report patchSize, padding and auto: true when autoConfig filled them.
 *   autoConfig:  { tier, maxOutputPixels, targetTileMs, probeFromCache, benchmarked }
 *   outputLimit: { maxOutputPixels, source: 'render'|'setup'|'auto', checked,
 *                  expected?: { width, height, pixels }, reason? }
 *   failedSteps > 0 (partial: true) only with stopWhenFails false.
 *   setupMs is 0 when the setup was already done; totalMs includes setupMs.
 * Intermediate messages:
 *   - only when the render triggered the setup, always sent, once:
 *     { status: 'progress', phase: 'setup', ...same content as the setup response, setupMs }
 *   - only with reportProgress:
 *     { status: 'progress', phase: 'render', step, totalSteps, model, progress: 0..1 }
 * If the implicit setup fails, the render ends with a final error message
 * (code from the setup, e.g. IMPORT_FAILED) and details.phase = 'setup'.
 *
 * Failures:
 *   - stopWhenFails true: the first failed operation ends the render with an error;
 *     details: { step, model, completedSteps, skippedSteps, steps }
 *   - stopWhenFails false: failed operations are skipped (the next one receives the last
 *     good image); if all operations fail the render ends with RENDER_FAILED
 *   - unrecoverable errors (GPU out of memory, GPU context lost, GPU limits, backend errors)
 *     always stop the render; details: { unrecoverable: true, reason, recreateWorker }.
 *     After a lost GPU context every request answers WORKER_UNUSABLE.
 *     Detection is heuristic; a browser/GPU crash that kills the tab cannot be caught.
 *
 * Render requests run one at a time (queue), so GPU memory usage does not overlap.
 * A render (or probe) can be stopped with action 'cancel': it then ends with CANCELLED.
 *
 * Output limit: checked after loading the models and before any processing, from the
 * scale factors (registry, else model definition; skipped if unknown). Precedence:
 * render maxOutputPixels > setup maxOutputPixels > estimate (only with autoConfig).
 *
 * ── action = 'probe' ────────────────────────────────────────────────────────
 * Returns a report on the device, kept in cache. Runs the setup first if needed.
 * Params:
 *   benchmark  boolean (default false) time one 64×64 tile per model (second run, after
 *              shader compilation); downloads the models if needed
 *   models     models to benchmark (same forms as preloadModels); default: loaded models,
 *              else ['ESRGANSlim2x']
 *   refresh    boolean (default false) recompute capabilities and benchmarks
 *   targetTileMs positive number (default: setup configuration, 100) target time per tile
 *              for the recommendations of this report only; the configuration is unchanged
 *   setup      object (optional): params for an implicit setup
 * Success response:
 *   { status: 'success', orchestratorVersion, capabilities: { backend, webgl, webgpu,
 *     hardwareConcurrency,
 *     deviceMemory, gpuRenderer }, benchmarks: { [model]: { msPerTile, firstRunMs, ... } },
 *     recommendations: { tier, maxOutputPixels, targetTileMs, models: { [model]:
 *     { patchSize, padding, estimatedTileMs } }, discouraged: [{ model, reason }] },
 *     probedAt, fromCache, setupMs }
 * Persistence (persistProbe, default true): the report is saved in IndexedDB whenever it
 * changes (new capabilities, refresh, new benchmarks, also those measured by autoConfig);
 * failed benchmarks are not saved. The saved report is read when the worker starts and
 * validated on first use: discarded if older than 30 days or if the TensorFlow.js backend,
 * its version or the GPU renderer differ. Report fields: source ('computed' | 'memory' |
 * 'storage'), persisted, savedAt, storedReportDiscarded (reason, once), storageError.
 * Recommendations are heuristics (thresholds to be calibrated on real devices); autoConfig
 * never changes the model of an operation, only patchSize/padding and the output limit.
 *
 * ── action = 'cancel' ───────────────────────────────────────────────────────
 * Stops render and probe requests; processed at once, also while a render is running.
 * Params (exactly one):
 *   target  requestId of the request to cancel (requests sent without requestId can
 *           only be cancelled with all)
 *   all     true: cancel every pending render and probe
 * Success response (always, also when nothing matched):
 *   { status: 'success', cancelled: [{ requestId, action, stage }] }
 * The cancelled request ends with error CANCELLED, details: { stage, ... }:
 *   - stage 'setup' | 'queued' | 'loading': answered at once. A shared setup or a model
 *     download goes on in the background and stays cached for the next requests.
 *   - stage 'running': stops at the next check, between tiles (cancelGranularity 'tile')
 *     or between operations ('operation'); a single untiled operation (patchSize null)
 *     cannot be interrupted. Render details: { step, model, completedSteps, steps }.
 *   - stage 'encoding': the encoded image is discarded.
 *   A cancelled probe keeps the benchmarks measured so far (details.benchmarked).
 * A setup cannot be cancelled. To stop everything at once, terminate the worker.
 * 'tile' granularity replaces tf.nextFrame, which UpscalerJS awaits between tiles, with a
 * yield to the event loop at most every 20 ms; if tf.nextFrame is read-only the
 * granularity is 'operation'.
 *
 * Error codes:
 *   INVALID_MESSAGE        message is not an object
 *   MISSING_ACTION         action property missing/empty
 *   INVALID_ACTION         action not allowed
 *   INVALID_PARAMS         wrong parameter types or invalid URLs
 *                          (details.param and details.index for operations/preloadModels)
 *   UNSUPPORTED_WORKER     worker created as a module (importScripts unavailable)
 *   UNSUPPORTED_ENV        APIs missing in the worker (OffscreenCanvas, createImageBitmap, ImageData)
 *   IMPORT_FAILED          no source could be loaded; details.attempts holds the diagnosis
 *                          (details.phase = 'setup' when raised by an implicit setup)
 *   IMAGE_DECODE_FAILED    input image could not be downloaded/decoded
 *   MODEL_LOAD_FAILED      model script or weights not loaded (details.model, details.stage)
 *   RENDER_FAILED          error during an operation (details.step, details.model, ...)
 *   OUTPUT_ENCODE_FAILED   error while encoding the final image
 *   OUTPUT_TOO_LARGE       the output would exceed maxOutputPixels (nothing executed)
 *   WORKER_UNUSABLE        the GPU context was lost: terminate and recreate the worker
 *   CANCELLED              the request was stopped by action 'cancel' (details.stage)
 *   UNEXPECTED_ERROR       unclassified error
 *
 * Per-attempt diagnosis (attempts[].reason):
 *   network_or_cors  fetch failed: no network, DNS, CORS/CSP block.
 *                    The browser does not expose the exact cause to scripts: check the console.
 *   http_error       the server answered with a non-2xx status (details.httpStatus)
 *   script_error     file is downloadable but importScripts fails (wrong MIME, syntax error)
 *   missing_global   script ran but did not define the expected global
 */

// biome-ignore lint/suspicious/noRedundantUseStrict: no explanation
"use strict";

/** Version of this worker (semver): returned as orchestratorVersion by setup and probe. */
const VERSION = "0.1.0";

const ALLOWED_ACTIONS = Object.freeze(["setup", "render", "probe", "cancel"]);

// Aligned default versions: upscaler 1.0.0-beta.19 declares peerDependency @tensorflow/tfjs ~4.11.0
const DEFAULT_VERSIONS = Object.freeze({
	upscaler: "1.0.0-beta.19",
	tfjs: "4.11.0",
});

// Characters allowed in an npm version/range/tag usable in a CDN URL
// (e.g. "1.0.0-beta.19", "4", "4.11", "^4.11.0", "~4.11.0", "latest")
const VERSION_PATTERN = /^[0-9A-Za-z.\-+~^]{1,64}$/;

const CDN_BUILDERS = Object.freeze({
	tfjs: (v) => [
		`https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@${v}/dist/tf.min.js`,
		`https://unpkg.com/@tensorflow/tfjs@${v}/dist/tf.min.js`,
	],
	upscaler: (v) => [
		`https://cdn.jsdelivr.net/npm/upscaler@${v}/dist/browser/umd/upscaler.min.js`,
		`https://unpkg.com/upscaler@${v}/dist/browser/umd/upscaler.min.js`,
	],
});

/**
 * Registry of all models listed at https://upscalerjs.com/models.
 * UMD paths, global names and versions taken from the package.json files published on npm.
 * A model is requested by its UMD global name (e.g. 'ESRGANSlim2x').
 * This is only the catalog: a model's UMD script is downloaded only when an
 * operation requests it, then it stays cached in the worker.
 */
const MODEL_REGISTRY = (() => {
	const reg = {};
	const add = (name, pkg, version, file, extra = {}) => {
		reg[name] = Object.freeze({
			pkg,
			version,
			file,
			globals: [name],
			...extra,
		});
	};

	// Upscaling: ESRGAN slim / medium / thick, scale 2x 3x 4x 8x (@1.0.0)
	for (const [family, dir] of [
		["Slim", "esrgan-slim"],
		["Medium", "esrgan-medium"],
		["Thick", "esrgan-thick"],
	]) {
		for (const scale of [2, 3, 4, 8]) {
			add(
				`ESRGAN${family}${scale}x`,
				`@upscalerjs/${dir}`,
				"1.0.0",
				`dist/umd/models/${dir}/src/x${scale}/index.min.js`,
				{ scale },
			);
		}
	}

	// Upscaling: ESRGAN legacy (@1.0.0)
	const legacy = "@upscalerjs/esrgan-legacy";
	add(
		"ESRGANLegacyDiv2kX2",
		legacy,
		"1.0.0",
		"dist/umd/models/esrgan-legacy/src/div2k/x2/index.min.js",
		{ scale: 2 },
	);
	add(
		"ESRGANLegacyDiv2kX3",
		legacy,
		"1.0.0",
		"dist/umd/models/esrgan-legacy/src/div2k/x3/index.min.js",
		{ scale: 3 },
	);
	add(
		"ESRGANLegacyDiv2kX4",
		legacy,
		"1.0.0",
		"dist/umd/models/esrgan-legacy/src/div2k/x4/index.min.js",
		{ scale: 4 },
	);
	add(
		"ESRGANLegacyPSNRSmall",
		legacy,
		"1.0.0",
		"dist/umd/models/esrgan-legacy/src/psnr-small/index.min.js",
	);
	add(
		"ESRGANLegacyGANS",
		legacy,
		"1.0.0",
		"dist/umd/models/esrgan-legacy/src/gans/index.min.js",
	);

	// Upscaling: default model (@1.0.0)
	add(
		"DefaultUpscalerJSModel",
		"@upscalerjs/default-model",
		"1.0.0",
		"dist/umd/index.min.js",
	);

	// MAXIM: deblurring, dehazing, denoising, deraining, low light, retouching (@0.1.0, scale 1x)
	for (const [name, dir] of [
		["MaximDeblurring", "maxim-deblurring"],
		["MaximDehazingIndoor", "maxim-dehazing-indoor"],
		["MaximDehazingOutdoor", "maxim-dehazing-outdoor"],
		["MaximDenoising", "maxim-denoising"],
		["MaximDeraining", "maxim-deraining"],
		["MaximEnhancement", "maxim-enhancement"],
		["MaximRetouching", "maxim-retouching"],
	]) {
		add(
			name,
			`@upscalerjs/${dir}`,
			"0.1.0",
			`dist/umd/models/${dir}/src/umd.min.js`,
			{ scale: 1 },
		);
	}

	return Object.freeze(reg);
})();

/**
 * Resolves the requested name to a registry key.
 * Accepts the optional 'UpscalerJS' prefix (e.g. 'UpscalerJSMaximDeblurring')
 * and the 'default' alias for DefaultUpscalerJSModel.
 */
function resolveModelName(requested) {
	if (MODEL_REGISTRY[requested]) return requested;
	if (requested === "default") return "DefaultUpscalerJSModel";
	const stripped = requested.replace(/^UpscalerJS/, "");
	return MODEL_REGISTRY[stripped] ? stripped : null;
}

const DEFAULT_OPERATION = Object.freeze({
	model: "ESRGANSlim2x",
	patchSize: 64,
	padding: 4,
});

const OUTPUT_FORMATS = Object.freeze(["dataURL", "blob"]);

// Candidate global names exposed by the UpscalerJS UMD build
const UPSCALER_GLOBALS = ["Upscaler", "UpscalerJS"];

const state = {
	ready: false,
	UpscalerCtor: null,
	sources: null, // { tfjs, upscaler } URLs actually loaded
	setupPromise: null, // serializes concurrent setups
	// updated by every setup
	config: {
		log: false,
		stopWhenFails: true,
		autoConfig: false,
		maxOutputPixels: null,
		targetTileMs: 100,
		persistProbe: true,
	},
	probe: null, // { capabilities, probedAt, benchmarks: Map<model key, entry> }
	modelSpecs: new Map(), // model key -> spec (for loaded models)
	definitions: new Map(), // model key -> { definition, url } (UMD script already run)
	upscalers: new Map(), // model key -> Promise<Upscaler> (shared by preloads and renders)
	loadedModels: new Set(), // model keys whose weights are loaded
	broken: null, // { reason } once the GPU context is lost: the worker is unusable
	renderQueue: Promise.resolve(), // serializes renders
	active: new Set(), // contexts of the cancellable requests not answered yet
	cancelGranularity: null, // 'tile' | 'operation', set by the setup
};

const LOG_PREFIX = "[UpscalerOrchestrator]";

// ─── Utility ────────────────────────────────────────────────────────────────

class OrchestratorError extends Error {
	constructor(code, message, details) {
		super(message);
		this.name = "OrchestratorError";
		this.code = code;
		this.details = details;
	}
}

function reply(action, requestId, payload) {
	const message = { action, requestId, ...payload };
	logMessage("→ sent", message);
	self.postMessage(message);
}

// ─── Logging ────────────────────────────────────────────────────────────────

function formatBytes(n) {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Short description of an image payload, logged instead of the image itself. */
function describeImage(value) {
	if (typeof ImageBitmap !== "undefined" && value instanceof ImageBitmap) {
		return `[ImageBitmap ${value.width}×${value.height}]`;
	}
	if (typeof ImageData !== "undefined" && value instanceof ImageData) {
		return `[ImageData ${value.width}×${value.height}]`;
	}
	if (typeof Blob !== "undefined" && value instanceof Blob) {
		const kind =
			typeof value.name === "string" ? `File "${value.name}"` : "Blob";
		return `[${kind} ${value.type || "unknown type"}, ${value.size} bytes]`;
	}
	if (typeof value === "string") {
		const match = /^data:([^;,]*)/.exec(value);
		if (match) {
			return `[data URL ${match[1] || "unknown type"}, ${formatBytes(value.length)}]`;
		}
		return value; // a plain URL is useful as it is
	}
	return `[${typeof value}]`;
}

/** Shallow copy of a message with the image replaced by its description. */
function sanitizeForLog(message) {
	if (!message || typeof message !== "object" || !("image" in message)) {
		return message;
	}
	return { ...message, image: describeImage(message.image) };
}

function logMessage(direction, message) {
	if (!state.config.log) return;
	console.log(`${LOG_PREFIX} ${direction}`, sanitizeForLog(message));
}

/**
 * Applies a `log` flag before the incoming message is logged, so the message that
 * turns logging on is logged too. Full validation happens later in the handlers.
 */
function applyLogFlagEarly(message) {
	if (!message || typeof message !== "object") return;
	if (message.action === "setup" && typeof message.log === "boolean") {
		state.config.log = message.log;
	} else if (
		(message.action === "render" || message.action === "probe") &&
		!state.ready &&
		message.setup &&
		typeof message.setup.log === "boolean"
	) {
		state.config.log = message.setup.log;
	}
}

// ─── Unrecoverable errors ───────────────────────────────────────────────────

/**
 * Heuristic classification: TensorFlow.js does not type its errors, so the reason is
 * inferred from the message (texts from the tfjs 4.11 WebGL backend and WebGPU).
 * Order matters: the first match wins.
 */
const UNRECOVERABLE_PATTERNS = [
	[
		"gpu_context_lost",
		/CONTEXT_LOST_WEBGL|context (?:was )?lost|disposed GPGPUContext|device (?:was )?lost/i,
	],
	[
		"gpu_out_of_memory",
		/OUT_OF_MEMORY|out ?of ?memory|\bOOM\b|failed to allocate/i,
	],
	["gpu_limit_exceeded", /greater than WebGL maximum/i],
	[
		"backend_error",
		/Failed to compile (?:fragment|vertex) shader|WebGL is disabled|Cannot get WebGL rendering context|GL context does not support/i,
	],
	["out_of_memory", /Array buffer allocation failed/i],
];

/** True when the WebGL context of the tfjs backend is lost (internal API, guarded). */
function isGpuContextLost() {
	try {
		const gl = self.tf?.backend?.()?.gpgpu?.gl;
		return typeof gl?.isContextLost === "function" && gl.isContextLost();
	} catch (_) {
		return false;
	}
}

/** @returns {string|null} reason of an unrecoverable error, or null */
function classifyUnrecoverable(err) {
	if (isGpuContextLost()) return "gpu_context_lost";
	const text = `${err?.name ?? ""} ${err?.message ?? String(err)}`;
	for (const [reason, pattern] of UNRECOVERABLE_PATTERNS) {
		if (pattern.test(text)) return reason;
	}
	return null;
}

/** Details added to an error caused by an unrecoverable condition. */
function unrecoverableDetails(reason) {
	if (!reason) return {};
	if (reason === "gpu_context_lost") state.broken = { reason };
	return {
		unrecoverable: true,
		reason,
		recreateWorker: reason === "gpu_context_lost",
	};
}

/** Normalizes any thrown value into { code, message, details, reason }. */
function analyzeError(err, fallbackCode) {
	const isKnown = err instanceof OrchestratorError;
	const reason =
		isKnown && err.details?.unrecoverable
			? err.details.reason
			: classifyUnrecoverable(err);
	return {
		code: isKnown ? err.code : fallbackCode,
		message: err?.message ? err.message : String(err),
		details: isKnown ? err.details : undefined,
		reason,
	};
}

function assertUsable() {
	if (!state.broken) return;
	throw new OrchestratorError(
		"WORKER_UNUSABLE",
		`The worker cannot be used anymore after an unrecoverable error (${state.broken.reason}): terminate it and create a new one`,
		{ unrecoverable: true, reason: state.broken.reason, recreateWorker: true },
	);
}

function replyError(action, requestId, err) {
	const isKnown = err instanceof OrchestratorError;
	reply(action, requestId, {
		status: "error",
		error: {
			code: isKnown ? err.code : "UNEXPECTED_ERROR",
			message: err?.message ? err.message : String(err),
			...(isKnown && err.details !== undefined ? { details: err.details } : {}),
		},
	});
}

/** Normalizes string | string[] | undefined into an array of absolute URLs. */
function normalizeUrls(value, paramName) {
	if (value === undefined || value === null) return [];
	const list = Array.isArray(value) ? value : [value];
	return list.map((u, i) => {
		if (typeof u !== "string" || u.trim() === "") {
			throw new OrchestratorError(
				"INVALID_PARAMS",
				`${paramName}${Array.isArray(value) ? `[${i}]` : ""} must be a non-empty string`,
			);
		}
		try {
			return new URL(u.trim(), self.location.href).href;
		} catch (_) {
			throw new OrchestratorError(
				"INVALID_PARAMS",
				`${paramName}: invalid URL "${u}"`,
			);
		}
	});
}

/** Validates an optional version; returns the default when missing. */
function normalizeVersion(value, paramName, fallback) {
	if (value === undefined || value === null) return fallback;
	if (typeof value !== "string" || !VERSION_PATTERN.test(value.trim())) {
		throw new OrchestratorError(
			"INVALID_PARAMS",
			`${paramName} is invalid: "${String(value)}"`,
			{ expected: VERSION_PATTERN.source },
		);
	}
	return encodeURIComponent(value.trim()).replace(/%5E/gi, "^");
}

function dedupe(list) {
	return [...new Set(list)];
}

/**
 * After an importScripts failure, tries a fetch to classify the cause.
 * Note: in classic workers importScripts loads cross-origin scripts without CORS,
 * while fetch requires CORS: a "network_or_cors" result here may therefore concern
 * only the diagnosis. The real reason stays visible in the browser console.
 */
async function diagnose(url, importError) {
	const base = {
		url,
		importError: importError?.message
			? importError.message
			: String(importError),
	};
	try {
		const res = await fetch(url, { method: "GET", cache: "no-store" });
		if (!res.ok) {
			return {
				...base,
				reason: "http_error",
				httpStatus: res.status,
				statusText: res.statusText,
			};
		}
		return {
			...base,
			reason: "script_error",
			httpStatus: res.status,
			contentType: res.headers.get("content-type"),
		};
	} catch (fetchErr) {
		return { ...base, reason: "network_or_cors", fetchError: fetchErr.message };
	}
}

/**
 * Tries the URLs in order until one loads and defines the expected global.
 * @returns {Promise<{url: string, value: any, attempts: object[]}>}
 */
async function loadFirstAvailable(urls, resolveGlobal, label) {
	const attempts = [];
	for (const url of urls) {
		try {
			self.importScripts(url); // synchronous, throws NetworkError / SyntaxError
		} catch (err) {
			attempts.push(await diagnose(url, err));
			continue;
		}
		const value = resolveGlobal();
		if (value) return { url, value, attempts };
		attempts.push({ url, reason: "missing_global" });
	}
	throw new OrchestratorError(
		"IMPORT_FAILED",
		`Unable to load ${label} from any of the ${urls.length} sources`,
		{ library: label, attempts },
	);
}

function resolveTf() {
	return self.tf && typeof self.tf.ready === "function" ? self.tf : null;
}

function resolveUpscaler() {
	for (const name of UPSCALER_GLOBALS) {
		const g = self[name];
		if (typeof g === "function") return g;
		if (g && typeof g.default === "function") return g.default;
	}
	return null;
}

// ─── Actions ────────────────────────────────────────────────────────────────

async function doSetup(params) {
	if (typeof self.importScripts !== "function") {
		throw new OrchestratorError(
			"UNSUPPORTED_WORKER",
			'importScripts unavailable: create the worker without { type: "module" }',
		);
	}

	const { upscalerUrl, tfjsUrl, useCdnFallback = true } = params;
	if (typeof useCdnFallback !== "boolean") {
		throw new OrchestratorError(
			"INVALID_PARAMS",
			"useCdnFallback must be a boolean",
		);
	}
	const versions = {
		upscaler: normalizeVersion(
			params.upscalerVersion,
			"upscalerVersion",
			DEFAULT_VERSIONS.upscaler,
		),
		tfjs: normalizeVersion(
			params.tfjsVersion,
			"tfjsVersion",
			DEFAULT_VERSIONS.tfjs,
		),
	};

	const upscalerUrls = dedupe([
		...normalizeUrls(upscalerUrl, "upscalerUrl"),
		...(useCdnFallback ? CDN_BUILDERS.upscaler(versions.upscaler) : []),
	]);
	const tfjsUrls = dedupe([
		...normalizeUrls(tfjsUrl, "tfjsUrl"),
		...(useCdnFallback ? CDN_BUILDERS.tfjs(versions.tfjs) : []),
	]);

	if (upscalerUrls.length === 0) {
		throw new OrchestratorError(
			"INVALID_PARAMS",
			"No source for UpscalerJS: provide upscalerUrl or enable useCdnFallback",
		);
	}

	// 1. TensorFlow.js (dependency of the UMD build)
	let tfSource = "preloaded";
	let tfAttempts = [];
	if (!resolveTf()) {
		if (tfjsUrls.length === 0) {
			throw new OrchestratorError(
				"INVALID_PARAMS",
				"TensorFlow.js missing: provide tfjsUrl or enable useCdnFallback",
			);
		}
		const tf = await loadFirstAvailable(tfjsUrls, resolveTf, "TensorFlow.js");
		tfSource = tf.url;
		tfAttempts = tf.attempts;
	}

	// 2. UpscalerJS
	const up = await loadFirstAvailable(
		upscalerUrls,
		resolveUpscaler,
		"UpscalerJS",
	);

	state.UpscalerCtor = up.value;
	state.sources = { tfjs: tfSource, upscaler: up.url };
	state.cancelGranularity = installYieldHook();
	state.ready = true;

	return {
		sources: state.sources,
		cancelGranularity: state.cancelGranularity,
		requestedVersions: useCdnFallback ? versions : null,
		availableModels: Object.keys(MODEL_REGISTRY),
		tfVersion: self.tf?.version ? self.tf.version.tfjs || null : null,
		// attempts that failed before the successful one (shows whether the fallback kicked in)
		failedAttempts: [...tfAttempts, ...up.attempts],
	};
}

/** Runs the setup once: concurrent callers share the same promise. */
function ensureSetup(params) {
	if (!state.setupPromise) {
		state.setupPromise = doSetup(params).finally(() => {
			state.setupPromise = null;
		});
	}
	return state.setupPromise;
}

/** Validates the configuration params (log, stopWhenFails): only the given ones. */
const CONFIG_VALIDATORS = Object.freeze({
	log: [(v) => typeof v === "boolean", "a boolean"],
	stopWhenFails: [(v) => typeof v === "boolean", "a boolean"],
	autoConfig: [(v) => typeof v === "boolean", "a boolean"],
	maxOutputPixels: [
		(v) => v === null || (Number.isInteger(v) && v > 0),
		"a positive integer or null",
	],
	targetTileMs: [
		(v) => typeof v === "number" && Number.isFinite(v) && v > 0,
		"a positive number",
	],
	persistProbe: [(v) => typeof v === "boolean", "a boolean"],
});

function normalizeConfig(params) {
	const config = {};
	for (const [key, [isValid, expected]] of Object.entries(CONFIG_VALIDATORS)) {
		if (params[key] === undefined) continue;
		if (!isValid(params[key])) {
			throw new OrchestratorError(
				"INVALID_PARAMS",
				`${key} must be ${expected}`,
				{
					param: key,
				},
			);
		}
		config[key] = params[key];
	}
	return config;
}

/**
 * Full setup: validates everything first (no download on invalid params), applies the
 * configuration, loads the libraries once and preloads the requested models.
 */
async function runSetup(params) {
	const config = normalizeConfig(params);
	const preloadSpecs = normalizePreloadModels(params.preloadModels);
	Object.assign(state.config, config);

	const base = state.ready
		? {
				alreadyLoaded: true,
				sources: state.sources,
				cancelGranularity: state.cancelGranularity,
				availableModels: Object.keys(MODEL_REGISTRY),
			}
		: { alreadyLoaded: false, ...(await ensureSetup(params)) };

	const preload =
		preloadSpecs.length > 0 ? await preloadModels(preloadSpecs) : undefined;

	return {
		orchestratorVersion: VERSION,
		...base,
		config: { ...state.config },
		loadedModels: [...state.loadedModels],
		...(preload ? { preload } : {}),
	};
}

async function handleSetup(params, requestId) {
	const result = await runSetup(params);
	reply("setup", requestId, { status: "success", ...result });
}

// ─── Render: validation ─────────────────────────────────────────────────────

function isPositiveInt(n) {
	return Number.isInteger(n) && n > 0;
}
function isNonNegativeInt(n) {
	return Number.isInteger(n) && n >= 0;
}

/**
 * Validates a model reference (registered name or { urls, global }) and builds its spec.
 * @param path   label used in error messages, e.g. "operations[0]"
 * @param param  "operations" | "preloadModels", reported in details.param
 */
function normalizeModelSpec(model, modelVersion, path, index, param) {
	const fail = (message) => {
		throw new OrchestratorError("INVALID_PARAMS", message, { param, index });
	};

	if (typeof model === "string") {
		const name = resolveModelName(model);
		const entry = name && MODEL_REGISTRY[name];
		if (!entry) fail(`${path}.model: model "${model}" is not registered`);
		const version = normalizeVersion(
			modelVersion,
			`${path}.modelVersion`,
			entry.version,
		);
		return {
			key: `${name}@${version}`,
			label: name,
			urls: [
				`https://cdn.jsdelivr.net/npm/${entry.pkg}@${version}/${entry.file}`,
				`https://unpkg.com/${entry.pkg}@${version}/${entry.file}`,
			],
			globals: entry.globals,
		};
	}
	if (model && typeof model === "object" && !Array.isArray(model)) {
		const { urls, global } = model;
		if (typeof global !== "string" || !/^[A-Za-z_$][\w$]*$/.test(global)) {
			fail(`${path}.model.global must be a valid JS identifier`);
		}
		const list = normalizeUrls(urls, `${path}.model.urls`);
		if (list.length === 0) fail(`${path}.model.urls is required`);
		return {
			key: `custom:${global}:${list.join("|")}`,
			label: global,
			urls: list,
			globals: [global],
		};
	}
	return fail(`${path}.model must be a string or { urls, global }`);
}

/** Validates a list of models (preloadModels, probe.models); returns unique specs. */
function normalizeModelList(value, param) {
	if (!Array.isArray(value)) {
		throw new OrchestratorError(
			"INVALID_PARAMS",
			`${param} must be an array of model names, { model, modelVersion } or { urls, global }`,
			{ param },
		);
	}
	const specs = value.map((entry, i) => {
		const path = `${param}[${i}]`;
		const isWrapper =
			entry &&
			typeof entry === "object" &&
			!Array.isArray(entry) &&
			"model" in entry;
		return isWrapper
			? normalizeModelSpec(entry.model, entry.modelVersion, path, i, param)
			: normalizeModelSpec(entry, undefined, path, i, param);
	});
	return [...new Map(specs.map((spec) => [spec.key, spec])).values()];
}

/** Validates setup.preloadModels ([] when empty/null). */
function normalizePreloadModels(value) {
	if (value === undefined || value === null) return [];
	return normalizeModelList(value, "preloadModels");
}

/** Validates a single operation and fills in the defaults. */
function normalizeOperation(raw, index) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new OrchestratorError(
			"INVALID_PARAMS",
			`operations[${index}] must be an object`,
			{ param: "operations", index },
		);
	}
	const op = { ...DEFAULT_OPERATION, ...raw };
	const fail = (message) => {
		throw new OrchestratorError("INVALID_PARAMS", message, {
			param: "operations",
			index,
		});
	};

	const modelSpec = normalizeModelSpec(
		op.model,
		op.modelVersion,
		`operations[${index}]`,
		index,
		"operations",
	);

	if (op.patchSize !== null && !isPositiveInt(op.patchSize)) {
		fail(`operations[${index}].patchSize must be an integer > 0 or null`);
	}
	if (!isNonNegativeInt(op.padding)) {
		fail(`operations[${index}].padding must be an integer >= 0`);
	}
	if (op.patchSize !== null && op.padding * 2 >= op.patchSize) {
		fail(
			`operations[${index}].padding (${op.padding}) must be less than patchSize/2 (${op.patchSize / 2})`,
		);
	}

	return {
		index,
		model: modelSpec,
		patchSize: op.patchSize,
		padding: op.padding,
		// autoConfig fills only what the caller did not set
		patchSizeGiven: raw.patchSize !== undefined,
		paddingGiven: raw.padding !== undefined,
	};
}

function normalizeRenderParams(params) {
	const {
		image,
		operations,
		outputFormat = "dataURL",
		outputType = "image/png",
		outputQuality,
		reportProgress = false,
		stopWhenFails,
		autoConfig,
		maxOutputPixels,
		setup = {},
	} = params;

	if (image === undefined || image === null) {
		throw new OrchestratorError(
			"INVALID_PARAMS",
			'Parameter "image" is required',
		);
	}
	if (!Array.isArray(operations) || operations.length === 0) {
		throw new OrchestratorError(
			"INVALID_PARAMS",
			'Parameter "operations" is required: non-empty array',
		);
	}
	if (!OUTPUT_FORMATS.includes(outputFormat)) {
		throw new OrchestratorError("INVALID_PARAMS", "Invalid outputFormat", {
			allowed: OUTPUT_FORMATS,
		});
	}
	if (typeof outputType !== "string" || !/^image\/[\w.+-]+$/.test(outputType)) {
		throw new OrchestratorError(
			"INVALID_PARAMS",
			"outputType must be an image/* MIME type",
		);
	}
	if (
		outputQuality !== undefined &&
		(typeof outputQuality !== "number" ||
			outputQuality < 0 ||
			outputQuality > 1)
	) {
		throw new OrchestratorError(
			"INVALID_PARAMS",
			"outputQuality must be a number between 0 and 1",
		);
	}
	if (typeof reportProgress !== "boolean") {
		throw new OrchestratorError(
			"INVALID_PARAMS",
			"reportProgress must be a boolean",
		);
	}
	if (stopWhenFails !== undefined && typeof stopWhenFails !== "boolean") {
		throw new OrchestratorError(
			"INVALID_PARAMS",
			"stopWhenFails must be a boolean",
			{ param: "stopWhenFails" },
		);
	}
	if (autoConfig !== undefined && typeof autoConfig !== "boolean") {
		throw new OrchestratorError(
			"INVALID_PARAMS",
			"autoConfig must be a boolean",
			{
				param: "autoConfig",
			},
		);
	}
	if (
		maxOutputPixels !== undefined &&
		maxOutputPixels !== null &&
		!(Number.isInteger(maxOutputPixels) && maxOutputPixels > 0)
	) {
		throw new OrchestratorError(
			"INVALID_PARAMS",
			"maxOutputPixels must be a positive integer or null",
			{ param: "maxOutputPixels" },
		);
	}
	if (setup === null || typeof setup !== "object" || Array.isArray(setup)) {
		throw new OrchestratorError(
			"INVALID_PARAMS",
			"setup must be an object with the same params as action 'setup'",
		);
	}

	return {
		image,
		operations: operations.map(normalizeOperation),
		outputFormat,
		outputType,
		outputQuality,
		reportProgress,
		stopWhenFails,
		autoConfig,
		maxOutputPixels,
		setup,
	};
}

// ─── Render: image input/output ─────────────────────────────────────────────

function assertImageEnv() {
	const missing = ["OffscreenCanvas", "createImageBitmap", "ImageData"].filter(
		(name) => typeof self[name] === "undefined",
	);
	if (missing.length) {
		throw new OrchestratorError(
			"UNSUPPORTED_ENV",
			`APIs unavailable in the worker: ${missing.join(", ")}`,
		);
	}
}

/** Converts the serialized input into ImageData. */
async function toImageData(image) {
	if (image instanceof ImageData) return image;

	let bitmap;
	try {
		if (typeof ImageBitmap !== "undefined" && image instanceof ImageBitmap) {
			bitmap = image;
		} else if (image instanceof Blob) {
			bitmap = await createImageBitmap(image);
		} else if (typeof image === "string") {
			const url = new URL(image, self.location.href).href;
			const res = await fetch(url);
			if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
			bitmap = await createImageBitmap(await res.blob());
		} else {
			throw new OrchestratorError(
				"INVALID_PARAMS",
				"image must be an ImageBitmap, ImageData, Blob or string (URL/data URL)",
			);
		}
	} catch (err) {
		if (err instanceof OrchestratorError) throw err;
		throw new OrchestratorError(
			"IMAGE_DECODE_FAILED",
			`Unable to obtain the image: ${err.message}`,
		);
	}

	try {
		const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
		const ctx = canvas.getContext("2d");
		ctx.drawImage(bitmap, 0, 0);
		return ctx.getImageData(0, 0, bitmap.width, bitmap.height);
	} finally {
		if (typeof bitmap.close === "function") bitmap.close(); // frees memory (even if transferred)
	}
}

/** Tensor3D/4D [h, w, 3] with values 0..255 -> image Blob. */
async function tensorToBlob(tensor, mimeType, quality) {
	const tf = self.tf;
	const rgb = tf.tidy(() => {
		const t3 = tensor.rank === 4 ? tensor.squeeze([0]) : tensor;
		return t3.clipByValue(0, 255).round().cast("int32");
	});
	try {
		const [height, width] = rgb.shape;
		const rgba = await tf.browser.toPixels(rgb); // Uint8ClampedArray RGBA
		const canvas = new OffscreenCanvas(width, height);
		canvas
			.getContext("2d")
			.putImageData(new ImageData(rgba, width, height), 0, 0);
		const blob = await canvas.convertToBlob(
			quality === undefined ? { type: mimeType } : { type: mimeType, quality },
		);
		return { blob, width, height };
	} finally {
		rgb.dispose();
	}
}

function blobToDataURL(blob) {
	if (typeof FileReaderSync !== "undefined") {
		return Promise.resolve(new FileReaderSync().readAsDataURL(blob));
	}
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(reader.result);
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});
}

// ─── Render: models ─────────────────────────────────────────────────────────

/**
 * Returns the Upscaler of a model, loading it at most once: concurrent callers
 * (preloads and renders) share the same promise. A failed load is removed from
 * the cache, so the next request retries.
 */
function getUpscaler(modelSpec) {
	let pending = state.upscalers.get(modelSpec.key);
	if (!pending) {
		pending = createUpscaler(modelSpec);
		state.upscalers.set(modelSpec.key, pending);
		state.modelSpecs.set(modelSpec.key, modelSpec);
		pending.catch(() => {
			if (state.upscalers.get(modelSpec.key) === pending) {
				state.upscalers.delete(modelSpec.key);
			}
		});
	}
	return pending;
}

/** Runs the model UMD script once and returns its definition. */
async function loadModelDefinition(modelSpec) {
	const cached = state.definitions.get(modelSpec.key);
	if (cached) return cached.definition;
	try {
		const loaded = await loadFirstAvailable(
			modelSpec.urls,
			() => {
				for (const name of modelSpec.globals) {
					const g = self[name];
					if (g && typeof g === "object")
						return g.default && typeof g.default === "object" ? g.default : g;
				}
				return null;
			},
			`model ${modelSpec.label}`,
		);
		state.definitions.set(modelSpec.key, {
			definition: loaded.value,
			url: loaded.url,
		});
		return loaded.value;
	} catch (err) {
		if (err instanceof OrchestratorError && err.code === "IMPORT_FAILED") {
			throw new OrchestratorError("MODEL_LOAD_FAILED", err.message, {
				model: modelSpec.label,
				stage: "script",
				...err.details,
			});
		}
		throw err;
	}
}

/** Creates the Upscaler and waits for its weights (`ready` in UpscalerJS 1.x). */
async function createUpscaler(modelSpec) {
	const definition = await loadModelDefinition(modelSpec);
	const upscaler = new state.UpscalerCtor({ model: definition });
	try {
		if (upscaler.ready && typeof upscaler.ready.then === "function") {
			await upscaler.ready;
		} else if (typeof upscaler.getModel === "function") {
			await upscaler.getModel();
		}
	} catch (err) {
		try {
			await upscaler.dispose?.();
		} catch (_) {
			// the instance is discarded anyway
		}
		throw new OrchestratorError(
			"MODEL_LOAD_FAILED",
			`Unable to load the weights of model ${modelSpec.label}: ${err?.message ? err.message : err}`,
			{
				model: modelSpec.label,
				stage: "weights",
				...unrecoverableDetails(classifyUnrecoverable(err)),
			},
		);
	}
	state.loadedModels.add(modelSpec.key);
	return upscaler;
}

/** Preloads models in parallel; never throws, failures are reported. */
async function preloadModels(specs) {
	const results = await Promise.allSettled(specs.map(getUpscaler));
	const loaded = [];
	const failed = [];
	results.forEach((result, i) => {
		if (result.status === "fulfilled") {
			loaded.push(specs[i].label);
			return;
		}
		const info = analyzeError(result.reason, "MODEL_LOAD_FAILED");
		failed.push({
			model: specs[i].label,
			error: {
				code: info.code,
				message: info.message,
				...(info.details !== undefined ? { details: info.details } : {}),
			},
		});
	});
	return { loaded, failed };
}

// ─── Render: execution ──────────────────────────────────────────────────────

/** Error that ends a render, listing what was completed and what was skipped. */
function stopError(
	info,
	index,
	label,
	steps,
	total,
	cause,
	beforeAnyWork = false,
) {
	const completedSteps = steps
		.filter((step) => step.status === "done")
		.map((step) => step.index);
	const skippedSteps = [];
	for (let k = beforeAnyWork ? 0 : index + 1; k < total; k++) {
		if (k !== index) skippedSteps.push(k);
	}
	const why = info.reason
		? `unrecoverable error: ${info.reason}`
		: "stopWhenFails";
	const skipped =
		skippedSteps.length > 0
			? ` Operations ${skippedSteps.join(", ")} skipped (${why}).`
			: info.reason
				? ` Render stopped (${why}).`
				: "";
	const none = beforeAnyWork ? " No operation was executed." : "";
	return new OrchestratorError(
		info.code,
		`Operation ${index} (${label}) failed: ${info.message}.${skipped}${none}`,
		{
			...(info.details || {}),
			step: index,
			model: label,
			cause,
			completedSteps,
			skippedSteps,
			steps,
			...unrecoverableDetails(info.reason),
		},
	);
}

async function doRender(opts, requestId, setupMs, ctx) {
	const tf = self.tf;
	const stopWhenFails = opts.stopWhenFails ?? state.config.stopWhenFails;
	const total = opts.operations.length;

	throwIfCancelled(ctx); // cancelled while queued
	ctx.stage = "loading";
	const t0 = performance.now();
	// decoding and downloads stop waiting at once on cancel (not GPU work: the queue can move on)
	const imageData = await guard(ctx, toImageData(opts.image));

	// Models of all operations, loaded in parallel (shared with pending preloads)
	const loads = await guard(
		ctx,
		Promise.allSettled(opts.operations.map((op) => getUpscaler(op.model))),
	);
	const steps = [];
	const cancelDetails = (index) => ({
		step: index,
		model: index === null ? null : opts.operations[index].model.label,
		completedSteps: steps
			.filter((step) => step.status === "done")
			.map((step) => step.index),
		steps,
	});

	// With stopWhenFails, a model that cannot be loaded ends the render before any work
	if (stopWhenFails) {
		const first = loads.findIndex((load) => load.status === "rejected");
		if (first !== -1) {
			const info = analyzeError(loads[first].reason, "MODEL_LOAD_FAILED");
			throw stopError(
				info,
				first,
				opts.operations[first].model.label,
				steps,
				total,
				"model_load",
				true,
			);
		}
	}

	// Auto configuration (patchSize/padding) and output limit, before any processing
	const autoInfo =
		(opts.autoConfig ?? state.config.autoConfig)
			? await applyAutoConfig(opts.operations, loads)
			: undefined;
	const limit = resolveOutputLimit(opts, autoInfo);
	const outputLimit = limit
		? checkOutputSize(imageData, opts.operations, loads, limit)
		: undefined;
	throwIfCancelled(ctx);
	ctx.stage = "running";

	let current;
	try {
		current = tf.browser.fromPixels(imageData, 3); // int32 [h, w, 3], 0..255
	} catch (err) {
		const reason = classifyUnrecoverable(err);
		throw new OrchestratorError(
			"RENDER_FAILED",
			`Unable to load the image into TensorFlow.js: ${err?.message ? err.message : err}`,
			{ step: null, ...unrecoverableDetails(reason) },
		);
	}

	try {
		for (let i = 0; i < total; i++) {
			// lets a 'cancel' message in, also when the yield hook is not installed
			await yieldToEventLoop();
			throwIfCancelled(ctx, cancelDetails(i));
			const op = opts.operations[i];
			const label = op.model.label;
			const inputSize = { width: current.shape[1], height: current.shape[0] };
			const ts = performance.now();
			const tiling = {
				patchSize: op.patchSize,
				padding: op.patchSize === null ? null : op.padding,
				...(op.auto ? { auto: true } : {}),
				...(op.autoError ? { autoError: op.autoError } : {}),
			};
			const fail = (info, cause) => {
				if (info.reason || stopWhenFails) {
					throw stopError(info, i, label, steps, total, cause);
				}
				steps.push({
					index: i,
					model: label,
					status: "failed",
					...tiling,
					inputSize,
					error: { code: info.code, message: info.message },
					ms: Math.round(performance.now() - ts),
				});
			};

			if (loads[i].status === "rejected") {
				fail(analyzeError(loads[i].reason, "MODEL_LOAD_FAILED"), "model_load");
				continue;
			}
			const upscaler = loads[i].value;

			const execOptions = { output: "tensor", signal: ctx.signal };
			// UpscalerJS awaits tf.nextFrame between tiles: replaced by the yield hook
			if (state.cancelGranularity === "tile") execOptions.awaitNextFrame = true;
			if (op.patchSize !== null) {
				execOptions.patchSize = op.patchSize;
				execOptions.padding = op.padding;
				if (opts.reportProgress) {
					execOptions.progress = (rate) => {
						reply("render", requestId, {
							status: "progress",
							phase: "render",
							step: i,
							totalSteps: total,
							model: label,
							progress: rate,
						});
					};
				}
			}

			let next;
			try {
				const run =
					typeof upscaler.execute === "function"
						? upscaler.execute
						: upscaler.upscale;
				next = await run.call(upscaler, current, execOptions);
				if (!next || typeof next.dispose !== "function") {
					throw new Error("the model did not return a tensor");
				}
			} catch (err) {
				// UpscalerJS throws its AbortError and disposes its tensors
				if (ctx.signal.aborted) throw cancelledError(ctx, cancelDetails(i));
				fail(analyzeError(err, "RENDER_FAILED"), "execution");
				continue;
			}

			current.dispose();
			current = next;
			steps.push({
				index: i,
				model: label,
				status: "done",
				...tiling,
				inputSize,
				outputSize: {
					width: current.shape[current.rank - 2],
					height: current.shape[current.rank - 3],
				},
				ms: Math.round(performance.now() - ts),
			});
		}

		const failedSteps = steps.filter((step) => step.status === "failed").length;
		if (failedSteps === total) {
			throw new OrchestratorError(
				"RENDER_FAILED",
				`All ${total} operations failed: no image was produced`,
				{ completedSteps: [], skippedSteps: [], steps },
			);
		}

		await yieldToEventLoop();
		throwIfCancelled(ctx, cancelDetails(null));
		ctx.stage = "encoding";
		let encoded;
		try {
			encoded = await tensorToBlob(
				current,
				opts.outputType,
				opts.outputQuality,
			);
		} catch (err) {
			throw new OrchestratorError(
				"OUTPUT_ENCODE_FAILED",
				`Image encoding failed: ${err?.message ? err.message : err}`,
				unrecoverableDetails(classifyUnrecoverable(err)),
			);
		}

		const image =
			opts.outputFormat === "blob"
				? encoded.blob
				: await blobToDataURL(encoded.blob);
		throwIfCancelled(ctx, cancelDetails(null)); // cancelled while encoding
		reply("render", requestId, {
			status: "success",
			image,
			width: encoded.width,
			height: encoded.height,
			mimeType: encoded.blob.type,
			// size of the encoded image file; a data URL string is ~4/3 larger (base64)
			bytes: encoded.blob.size,
			steps,
			failedSteps,
			partial: failedSteps > 0,
			...(autoInfo ? { autoConfig: autoInfo } : {}),
			...(outputLimit ? { outputLimit } : {}),
			setupMs,
			totalMs: Math.round(performance.now() - t0) + setupMs,
		});
	} finally {
		if (current && !current.isDisposed) current.dispose();
	}
}

/**
 * Implicit setup for a render or probe sent before any 'setup': waits for the shared setup,
 * reports it as a 'setup' phase progress message and tags failures with phase 'setup'.
 * @returns {Promise<number>} setup duration in ms
 */
async function setupForRequest(action, setupParams, requestId, ctx) {
	const ts = performance.now();
	let result;
	try {
		result = await runSetup(setupParams);
	} catch (err) {
		const isKnown = err instanceof OrchestratorError;
		throw new OrchestratorError(
			isKnown ? err.code : "UNEXPECTED_ERROR",
			err?.message ? err.message : String(err),
			{ ...(isKnown && err.details ? err.details : {}), phase: "setup" },
		);
	}
	const setupMs = Math.round(performance.now() - ts);
	// a request cancelled during the setup has already received its final message
	if (ctx.signal.aborted) return setupMs;
	reply(action, requestId, {
		status: "progress",
		phase: "setup",
		...result,
		setupMs,
	});
	return setupMs;
}

async function handleRender(params, requestId) {
	// Validate immediately, before any download and before entering the queue
	const opts = normalizeRenderParams(params);
	assertImageEnv();
	const ctx = trackRequest(
		"render",
		requestId,
		state.ready ? "queued" : "setup",
	);
	try {
		// Setup on demand: done once, shared by concurrent renders
		const setupMs = state.ready
			? 0
			: await guard(ctx, setupForRequest("render", opts.setup, requestId, ctx));
		ctx.stage = "queued";
		// Queue: one render at a time; a failed render does not block the next ones
		const job = state.renderQueue.then(() =>
			doRender(opts, requestId, setupMs, ctx),
		);
		state.renderQueue = job.catch(() => {});
		await guard(ctx, job);
	} finally {
		untrackRequest(ctx);
	}
}

// ─── Probe: device capabilities, benchmarks, recommendations ────────────────

// ─── Probe persistence (IndexedDB) ──────────────────────────────────────────

const PROBE_STORE = Object.freeze({
	db: "upscalerOrchestrator",
	store: "probe",
	key: "report",
	schema: 1,
	maxAgeDays: 30,
});

function openProbeStore() {
	return new Promise((resolve, reject) => {
		if (typeof indexedDB === "undefined") {
			reject(new Error("IndexedDB is not available"));
			return;
		}
		const request = indexedDB.open(PROBE_STORE.db, 1);
		request.onupgradeneeded = () =>
			request.result.createObjectStore(PROBE_STORE.store);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
		request.onblocked = () => reject(new Error("IndexedDB open blocked"));
	});
}

/** Runs one request on the store and resolves when its transaction completes. */
async function probeStoreRequest(mode, makeRequest) {
	const db = await openProbeStore();
	try {
		return await new Promise((resolve, reject) => {
			const tx = db.transaction(PROBE_STORE.store, mode);
			const request = makeRequest(tx.objectStore(PROBE_STORE.store));
			tx.oncomplete = () => resolve(request.result);
			tx.onerror = () => reject(tx.error || request.error);
			tx.onabort = () => reject(tx.error || new Error("transaction aborted"));
		});
	} finally {
		db.close();
	}
}

/** Read once when the worker starts; null when missing or unreadable. */
function loadStoredProbe() {
	return probeStoreRequest("readonly", (store) =>
		store.get(PROBE_STORE.key),
	).catch(() => null);
}

/** Started immediately; consumed by the first ensureProbe(). */
state.storedProbe = loadStoredProbe();

/** What a saved report must still match to be reused. */
async function currentFingerprint() {
	const tf = self.tf;
	try {
		await tf.ready();
	} catch (_) {
		// compared as it is
	}
	return {
		backend: typeof tf.getBackend === "function" ? tf.getBackend() : null,
		tfjsVersion: tf.version?.tfjs ?? null,
		gpuRenderer: readGpuRenderer(),
	};
}

/** @returns {Promise<string|null>} why a saved report cannot be reused, or null */
async function storedProbeMismatch(stored) {
	if (stored?.schema !== PROBE_STORE.schema) return "unknown format";
	const age = Date.now() - Date.parse(stored.savedAt);
	if (!(age >= 0 && age <= PROBE_STORE.maxAgeDays * 86_400_000)) {
		return `older than ${PROBE_STORE.maxAgeDays} days`;
	}
	const now = await currentFingerprint();
	for (const key of ["backend", "tfjsVersion", "gpuRenderer"]) {
		if (stored.fingerprint?.[key] !== now[key]) {
			return `${key} changed (${stored.fingerprint?.[key]} → ${now[key]})`;
		}
	}
	return null;
}

/** Saves the current report (successful benchmarks only) unless persistProbe is false. */
async function saveProbe() {
	const probe = state.probe;
	if (!state.config.persistProbe) {
		probe.persisted = false;
		return;
	}
	const savedAt = new Date().toISOString();
	const record = {
		schema: PROBE_STORE.schema,
		savedAt,
		probedAt: probe.probedAt,
		fingerprint: {
			backend: probe.capabilities.backend,
			tfjsVersion: self.tf?.version?.tfjs ?? null,
			gpuRenderer: probe.capabilities.gpuRenderer,
		},
		capabilities: probe.capabilities,
		benchmarks: [...probe.benchmarks.values()].filter((bench) => !bench.error),
	};
	try {
		await probeStoreRequest("readwrite", (store) =>
			store.put(record, PROBE_STORE.key),
		);
		probe.persisted = true;
		probe.savedAt = savedAt;
		delete probe.storageError;
	} catch (err) {
		probe.persisted = false;
		probe.storageError = err?.message ? err.message : String(err);
	}
}

const BENCHMARK_TILE = 64;
const PATCH_CANDIDATES = [64, 128, 192, 256];

/**
 * Heuristic limits per device tier (to be calibrated on real devices).
 * gpu-high: >= 8 GB device memory and a large max texture (or a large WebGPU buffer).
 */
const MAX_OUTPUT_PIXELS_BY_TIER = Object.freeze({
	cpu: 2_000_000,
	"gpu-low": 8_000_000,
	"gpu-high": 33_000_000,
});

/** Reads a tfjs environment flag without throwing (flags exist only for loaded backends). */
function readTfFlag(name, kind) {
	try {
		const env = self.tf.env();
		return kind === "bool" ? env.getBool(name) : env.getNumber(name);
	} catch (_) {
		return null;
	}
}

/** Renderer string of the GPU, when the browser exposes it (may be masked). */
function readGpuRenderer() {
	try {
		if (typeof OffscreenCanvas === "undefined") return null;
		const canvas = new OffscreenCanvas(1, 1);
		const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
		if (!gl) return null;
		const ext = gl.getExtension("WEBGL_debug_renderer_info");
		const renderer = ext
			? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)
			: gl.getParameter(gl.RENDERER);
		gl.getExtension("WEBGL_lose_context")?.loseContext(); // release this probe context only
		return renderer || null;
	} catch (_) {
		return null;
	}
}

async function readWebGpu() {
	try {
		const gpu = self.navigator?.gpu;
		if (!gpu) return null;
		const adapter = await gpu.requestAdapter();
		if (!adapter) return { available: false };
		const info = adapter.info ?? (await adapter.requestAdapterInfo?.()) ?? {};
		return {
			available: true,
			adapter: {
				vendor: info.vendor || null,
				architecture: info.architecture || null,
				device: info.device || null,
				description: info.description || null,
			},
			limits: {
				maxBufferSize: adapter.limits?.maxBufferSize ?? null,
				maxStorageBufferBindingSize:
					adapter.limits?.maxStorageBufferBindingSize ?? null,
			},
		};
	} catch (_) {
		return null;
	}
}

async function collectCapabilities() {
	const tf = self.tf;
	try {
		await tf.ready();
	} catch (_) {
		// the backend name below tells what is available
	}
	const backend = typeof tf.getBackend === "function" ? tf.getBackend() : null;
	return {
		backend,
		webgl:
			backend === "webgl"
				? {
						version: readTfFlag("WEBGL_VERSION"),
						maxTextureSize: readTfFlag("WEBGL_MAX_TEXTURE_SIZE"),
						float32Render: readTfFlag("WEBGL_RENDER_FLOAT32_ENABLED", "bool"),
					}
				: null,
		webgpu: await readWebGpu(),
		hardwareConcurrency: self.navigator?.hardwareConcurrency ?? null,
		deviceMemory: self.navigator?.deviceMemory ?? null,
		gpuRenderer: readGpuRenderer(),
	};
}

/** Collects the capabilities once (or again with refresh); benchmarks are kept per model. */
async function ensureProbe(refresh = false) {
	if (state.probe && !refresh) return false;

	// The report saved by a previous session is considered once, on first use
	const stored = await state.storedProbe;
	state.storedProbe = Promise.resolve(null);
	let discarded;
	if (stored && !refresh && state.config.persistProbe) {
		discarded = await storedProbeMismatch(stored);
		if (!discarded) {
			state.probe = {
				capabilities: stored.capabilities,
				probedAt: stored.probedAt,
				benchmarks: new Map(stored.benchmarks.map((b) => [b.key, b])),
				persisted: true,
				savedAt: stored.savedAt,
				restored: true, // answered as source 'storage' once
			};
			return false;
		}
	}

	state.probe = {
		capabilities: await collectCapabilities(),
		probedAt: new Date().toISOString(),
		benchmarks: new Map(),
		persisted: false,
		...(discarded ? { storedReportDiscarded: discarded } : {}),
	};
	return true;
}

/**
 * Times one 64×64 tile with the model. The first run includes shader compilation,
 * so the second one is measured; `data()` waits for the GPU to finish.
 * Never throws: failures are stored in the benchmark entry.
 */
async function measureModel(spec) {
	const tf = self.tf;
	const entry = { model: spec.label, key: spec.key, tileSize: BENCHMARK_TILE };
	let input;
	try {
		const upscaler = await getUpscaler(spec);
		const run =
			typeof upscaler.execute === "function"
				? upscaler.execute
				: upscaler.upscale;
		input = tf.randomUniform(
			[BENCHMARK_TILE, BENCHMARK_TILE, 3],
			0,
			256,
			"int32",
		);
		const times = [];
		for (let k = 0; k < 2; k++) {
			const ts = performance.now();
			const out = await run.call(upscaler, input, { output: "tensor" });
			await out?.data?.();
			out?.dispose?.();
			times.push(performance.now() - ts);
		}
		entry.firstRunMs = Math.round(times[0]);
		entry.msPerTile = Math.max(1, Math.round(times[1]));
	} catch (err) {
		const info = analyzeError(err, "BENCHMARK_FAILED");
		entry.error = {
			code: info.code,
			message: info.message,
			...unrecoverableDetails(info.reason),
		};
	} finally {
		input?.dispose?.();
	}
	entry.measuredAt = new Date().toISOString();
	state.probe.benchmarks.set(spec.key, entry);
	return entry;
}

function deviceTier(capabilities) {
	if (capabilities.backend !== "webgl" && capabilities.backend !== "webgpu") {
		return "cpu";
	}
	const memory = capabilities.deviceMemory ?? 4; // unknown: be prudent
	const bigTexture = (capabilities.webgl?.maxTextureSize ?? 0) >= 16384;
	const bigBuffer =
		(capabilities.webgpu?.limits?.maxBufferSize ?? 0) >= 2 ** 30;
	return memory >= 8 && (bigTexture || bigBuffer) ? "gpu-high" : "gpu-low";
}

function estimateMaxOutputPixels(capabilities, tier) {
	const byTier = MAX_OUTPUT_PIXELS_BY_TIER[tier];
	const texture = capabilities.webgl?.maxTextureSize;
	return texture ? Math.min(byTier, texture * texture) : byTier;
}

function paddingFor(patchSize) {
	return Math.min(
		Math.max(2, Math.round(patchSize / 16)),
		Math.ceil(patchSize / 2) - 1,
	);
}

/** Largest patch size whose estimated time (proportional to the tile area) fits the target. */
function recommendTiling(msPerTile, targetTileMs) {
	let patchSize = PATCH_CANDIDATES[0];
	for (const candidate of PATCH_CANDIDATES) {
		if (msPerTile * (candidate / BENCHMARK_TILE) ** 2 <= targetTileMs) {
			patchSize = candidate;
		}
	}
	return {
		patchSize,
		padding: paddingFor(patchSize),
		estimatedTileMs: Math.round(msPerTile * (patchSize / BENCHMARK_TILE) ** 2),
	};
}

function discouragedModels(tier, benchmarks, targetTileMs) {
	const list = [];
	for (const name of Object.keys(MODEL_REGISTRY)) {
		if (tier === "cpu" && name.startsWith("Maxim")) {
			list.push({
				model: name,
				reason: "unquantized MAXIM model: too slow without a GPU",
			});
		} else if (tier === "cpu" && name.startsWith("ESRGANThick")) {
			list.push({
				model: name,
				reason: "thick ESRGAN model: too slow without a GPU",
			});
		} else if (tier !== "gpu-high" && /8x$/.test(name)) {
			list.push({
				model: name,
				reason: "8× output needs a lot of memory on this device",
			});
		}
	}
	for (const bench of benchmarks) {
		if (
			bench.msPerTile > targetTileMs &&
			!list.some((d) => d.model === bench.model)
		) {
			list.push({
				model: bench.model,
				reason: `slow on this device: ~${bench.msPerTile} ms per ${BENCHMARK_TILE} px tile (target ${targetTileMs} ms)`,
			});
		}
	}
	return list;
}

/** @param target target time per tile (default: the setup configuration) */
function computeRecommendations(target = state.config.targetTileMs) {
	const { capabilities, benchmarks } = state.probe;
	const tier = deviceTier(capabilities);
	const measured = [...benchmarks.values()].filter((b) => !b.error);
	const models = {};
	for (const bench of measured) {
		models[bench.model] = recommendTiling(bench.msPerTile, target);
	}
	return {
		tier,
		maxOutputPixels: estimateMaxOutputPixels(capabilities, tier),
		targetTileMs: target,
		models,
		discouraged: discouragedModels(tier, measured, target),
	};
}

function buildReport(fromCache, targetTileMs) {
	const { capabilities, benchmarks, probedAt } = state.probe;
	return {
		orchestratorVersion: VERSION,
		capabilities,
		benchmarks: Object.fromEntries(
			[...benchmarks.values()].map((bench) => [bench.model, bench]),
		),
		recommendations: computeRecommendations(targetTileMs),
		probedAt,
		fromCache,
		...takeStorageInfo(fromCache),
	};
}

/** Persistence fields of a report; one-shot notes are reported once. */
function takeStorageInfo(fromCache) {
	const probe = state.probe;
	let source = "computed";
	if (fromCache) source = probe.restored ? "storage" : "memory";
	const info = {
		source,
		persisted: Boolean(probe.persisted),
		...(probe.savedAt ? { savedAt: probe.savedAt } : {}),
		...(probe.storageError ? { storageError: probe.storageError } : {}),
		...(probe.storedReportDiscarded
			? { storedReportDiscarded: probe.storedReportDiscarded }
			: {}),
	};
	delete probe.restored;
	delete probe.storedReportDiscarded;
	return info;
}

/** Benchmark targets when probe.models is omitted: loaded models, else ESRGANSlim2x. */
function defaultBenchmarkSpecs() {
	const loaded = [...state.loadedModels]
		.map((key) => state.modelSpecs.get(key))
		.filter(Boolean);
	return loaded.length > 0
		? loaded
		: [normalizeModelSpec("ESRGANSlim2x", undefined, "models[0]", 0, "models")];
}

function normalizeProbeParams(params) {
	const {
		benchmark = false,
		refresh = false,
		models,
		targetTileMs,
		setup = {},
	} = params;
	for (const [key, value] of [
		["benchmark", benchmark],
		["refresh", refresh],
	]) {
		if (typeof value !== "boolean") {
			throw new OrchestratorError(
				"INVALID_PARAMS",
				`${key} must be a boolean`,
				{
					param: key,
				},
			);
		}
	}
	if (
		targetTileMs !== undefined &&
		!(
			typeof targetTileMs === "number" &&
			Number.isFinite(targetTileMs) &&
			targetTileMs > 0
		)
	) {
		throw new OrchestratorError(
			"INVALID_PARAMS",
			"targetTileMs must be a positive number",
			{ param: "targetTileMs" },
		);
	}
	if (setup === null || typeof setup !== "object" || Array.isArray(setup)) {
		throw new OrchestratorError(
			"INVALID_PARAMS",
			"setup must be an object with the same params as action 'setup'",
			{ param: "setup" },
		);
	}
	const specs =
		models === undefined || models === null
			? null
			: normalizeModelList(models, "models");
	return { benchmark, refresh, models: specs, targetTileMs, setup };
}

async function runProbe(opts, ctx) {
	throwIfCancelled(ctx); // cancelled while queued
	ctx.stage = "running";
	const benchmarked = [];
	ctx.progress = { benchmarked };
	let computed = await ensureProbe(opts.refresh);
	try {
		if (opts.benchmark) {
			for (const spec of opts.models ?? defaultBenchmarkSpecs()) {
				if (!opts.refresh && state.probe.benchmarks.has(spec.key)) continue;
				// a download stops waiting at once on cancel (it goes on and stays cached)
				ctx.stage = "loading";
				await guard(
					ctx,
					getUpscaler(spec).catch(() => {}),
				);
				ctx.stage = "running";
				await yieldToEventLoop();
				throwIfCancelled(ctx);
				await measureModel(spec);
				benchmarked.push(spec.label);
				computed = true;
			}
		}
	} finally {
		// benchmarks measured before a cancel are kept, in memory and in storage
		if (computed) await saveProbe();
	}
	await yieldToEventLoop();
	throwIfCancelled(ctx); // cancelled during the last benchmark
	// recommendations are recomputed from the (cached) benchmarks: a different
	// target never re-runs the measurements
	return buildReport(!computed, opts.targetTileMs ?? state.config.targetTileMs);
}

async function handleProbe(params, requestId) {
	const opts = normalizeProbeParams(params);
	const ctx = trackRequest(
		"probe",
		requestId,
		state.ready ? "queued" : "setup",
	);
	try {
		const setupMs = state.ready
			? 0
			: await guard(ctx, setupForRequest("probe", opts.setup, requestId, ctx));
		ctx.stage = "queued";
		// In the render queue: benchmarks must not overlap renders on the GPU
		const job = state.renderQueue.then(() => runProbe(opts, ctx));
		state.renderQueue = job.catch(() => {});
		const report = await guard(ctx, job);
		reply("probe", requestId, { status: "success", ...report, setupMs });
	} finally {
		untrackRequest(ctx);
	}
}

// ─── Auto configuration and output limit ────────────────────────────────────

/**
 * Fills patchSize/padding of the operations that did not set them, from the
 * benchmark of their model (measured now if missing). Never changes the model.
 */
async function applyAutoConfig(operations, loads) {
	const probeFromCache = !(await ensureProbe(false));
	const benchmarked = [];
	for (let i = 0; i < operations.length; i++) {
		const op = operations[i];
		if (loads[i].status !== "fulfilled") continue;
		if (op.patchSizeGiven && (op.paddingGiven || op.patchSize === null))
			continue;
		let bench = state.probe.benchmarks.get(op.model.key);
		if (!bench) {
			bench = await measureModel(op.model);
			benchmarked.push(op.model.label);
		}
		if (bench.error) {
			op.autoError = bench.error.message;
			continue;
		}
		const rec = recommendTiling(bench.msPerTile, state.config.targetTileMs);
		if (!op.patchSizeGiven) op.patchSize = rec.patchSize;
		if (!op.paddingGiven) op.padding = paddingFor(op.patchSize);
		while (op.padding * 2 >= op.patchSize) op.patchSize += BENCHMARK_TILE;
		op.auto = true;
	}
	if (!probeFromCache || benchmarked.length > 0) await saveProbe();
	const rec = computeRecommendations();
	return {
		tier: rec.tier,
		maxOutputPixels: rec.maxOutputPixels,
		targetTileMs: rec.targetTileMs,
		probeFromCache,
		benchmarked,
	};
}

/** Limit precedence: render param (null disables) > setup config > auto estimate. */
function resolveOutputLimit(opts, autoInfo) {
	if (opts.maxOutputPixels === null) return null;
	if (opts.maxOutputPixels !== undefined) {
		return { maxOutputPixels: opts.maxOutputPixels, source: "render" };
	}
	if (state.config.maxOutputPixels) {
		return { maxOutputPixels: state.config.maxOutputPixels, source: "setup" };
	}
	if (autoInfo)
		return { maxOutputPixels: autoInfo.maxOutputPixels, source: "auto" };
	return null;
}

/** Scale factor of an operation: registry, else model definition; null if unknown. */
function predictScale(op, load) {
	if (load.status !== "fulfilled") return 1; // skipped operation
	if (!op.model.key.startsWith("custom:")) {
		const registered = MODEL_REGISTRY[op.model.label]?.scale;
		if (registered) return registered;
	}
	const scale = state.definitions.get(op.model.key)?.definition?.scale;
	return typeof scale === "number" && scale > 0 ? scale : null;
}

/** Throws OUTPUT_TOO_LARGE before any processing when the limit would be exceeded. */
function checkOutputSize(imageData, operations, loads, limit) {
	let factor = 1;
	for (let i = 0; i < operations.length; i++) {
		const scale = predictScale(operations[i], loads[i]);
		if (scale === null) {
			return {
				...limit,
				checked: false,
				reason: `unknown scale factor for model ${operations[i].model.label}`,
			};
		}
		factor *= scale;
	}
	const width = imageData.width * factor;
	const height = imageData.height * factor;
	const pixels = width * height;
	if (pixels > limit.maxOutputPixels) {
		throw new OrchestratorError(
			"OUTPUT_TOO_LARGE",
			`The output would be ${width}×${height} (${pixels} pixels), over the limit of ${limit.maxOutputPixels} pixels (${limit.source}): no operation was executed`,
			{ width, height, pixels, ...limit },
		);
	}
	return { ...limit, checked: true, expected: { width, height, pixels } };
}

// ─── Cancellation ───────────────────────────────────────────────────────────

/** Minimum interval between two yields of the hook (see nextFrameHook). */
const YIELD_EVERY_MS = 20;
let lastYield = 0;

/** Resolves after the tasks already queued (e.g. a 'cancel' message) have run. */
function yieldToEventLoop() {
	return new Promise((resolve) => {
		const channel = new MessageChannel();
		channel.port1.onmessage = () => {
			channel.port1.close();
			resolve();
		};
		channel.port2.postMessage(null);
	});
}

/**
 * Replacement for tf.nextFrame. With awaitNextFrame, UpscalerJS awaits it at every check
 * between tiles: the original waits for an animation frame (~16 ms) each time, this one
 * yields to the event loop at most every YIELD_EVERY_MS, so a 'cancel' message is
 * received during a long operation at a negligible cost.
 */
function nextFrameHook() {
	const now = performance.now();
	if (now - lastYield < YIELD_EVERY_MS) return Promise.resolve();
	lastYield = now;
	return yieldToEventLoop();
}

/**
 * Installs nextFrameHook on the tf global (UpscalerJS reads tf.nextFrame at call time).
 * @returns {'tile'|'operation'} 'operation' when the export is read-only
 */
function installYieldHook() {
	const tf = self.tf;
	try {
		if (tf && typeof MessageChannel === "function") {
			tf.nextFrame = nextFrameHook;
			if (tf.nextFrame === nextFrameHook) return "tile";
		}
	} catch (_) {
		// read-only export (e.g. an ES module namespace): checks between operations only
	}
	return "operation";
}

/**
 * Context of a cancellable request (render, probe).
 * stage: 'setup' | 'queued' | 'loading' | 'running' | 'encoding'.
 * On cancel, `early` rejects at once unless the request is using the GPU ('running',
 * 'encoding'): that work stops by itself at the next check, so the queue never overlaps.
 */
function trackRequest(action, requestId, stage) {
	const controller = new AbortController();
	const ctx = {
		action,
		requestId,
		stage,
		controller,
		signal: controller.signal,
		cancelledStage: null,
		progress: {}, // added to the CANCELLED details (e.g. probe benchmarks)
	};
	ctx.early = new Promise((_, reject) => {
		controller.signal.addEventListener(
			"abort",
			() => {
				ctx.cancelledStage = ctx.stage;
				if (ctx.stage !== "running" && ctx.stage !== "encoding") {
					reject(cancelledError(ctx));
				}
			},
			{ once: true },
		);
	});
	ctx.early.catch(() => {});
	state.active.add(ctx);
	return ctx;
}

function untrackRequest(ctx) {
	state.active.delete(ctx);
}

/** Waits for `promise`, or rejects with CANCELLED as soon as the request is cancelled. */
function guard(ctx, promise) {
	return Promise.race([promise, ctx.early]);
}

function cancelledError(ctx, details = {}) {
	const stage = ctx.cancelledStage ?? ctx.stage;
	return new OrchestratorError(
		"CANCELLED",
		`The ${ctx.action} request was cancelled (stage: ${stage})`,
		{ stage, ...ctx.progress, ...details },
	);
}

function throwIfCancelled(ctx, details) {
	if (ctx.signal.aborted) throw cancelledError(ctx, details);
}

function normalizeCancelParams(params) {
	const { all = false, target } = params;
	if (typeof all !== "boolean") {
		throw new OrchestratorError("INVALID_PARAMS", "all must be a boolean", {
			param: "all",
		});
	}
	if (all === (target !== undefined)) {
		throw new OrchestratorError(
			"INVALID_PARAMS",
			"Pass either target (the requestId to cancel) or all: true",
			{ param: "target" },
		);
	}
	return { all, target };
}

async function handleCancel(params, requestId) {
	const opts = normalizeCancelParams(params);
	const cancelled = [];
	for (const ctx of state.active) {
		if (ctx.signal.aborted) continue; // already cancelled
		if (!opts.all && ctx.requestId !== opts.target) continue;
		cancelled.push({
			requestId: ctx.requestId,
			action: ctx.action,
			stage: ctx.stage,
		});
		ctx.controller.abort();
	}
	// sent before the CANCELLED errors (they settle in later microtasks)
	reply("cancel", requestId, { status: "success", cancelled });
}

const HANDLERS = Object.freeze({
	setup: handleSetup,
	render: handleRender,
	probe: handleProbe,
	cancel: handleCancel,
});

// ─── Dispatcher ─────────────────────────────────────────────────────────────

self.addEventListener("message", async (event) => {
	const msg = event.data;
	const requestId = msg && typeof msg === "object" ? msg.requestId : undefined;
	const action = msg && typeof msg === "object" ? msg.action : undefined;

	applyLogFlagEarly(msg);
	logMessage("← received", msg);

	try {
		if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
			throw new OrchestratorError(
				"INVALID_MESSAGE",
				"The message must be an object",
			);
		}
		if (action === undefined || action === null || action === "") {
			throw new OrchestratorError(
				"MISSING_ACTION",
				'Missing "action" property',
			);
		}
		if (typeof action !== "string" || !ALLOWED_ACTIONS.includes(action)) {
			throw new OrchestratorError(
				"INVALID_ACTION",
				`action "${String(action)}" is not allowed`,
				{ allowed: ALLOWED_ACTIONS },
			);
		}
		if (action !== "cancel") assertUsable();
		await HANDLERS[action](msg, requestId);
	} catch (err) {
		replyError(typeof action === "string" ? action : null, requestId, err);
	}
});

// Uncaught errors: reported to the main thread instead of staying silent
self.addEventListener("unhandledrejection", (event) => {
	replyError(null, undefined, event.reason || new Error("unhandled rejection"));
});
