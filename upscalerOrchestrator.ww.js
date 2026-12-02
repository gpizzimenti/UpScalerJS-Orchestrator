/**
 * upscalerOrchestrator.ww.js
 *
 * CLASSIC (non-module) Web Worker that orchestrates UpscalerJS.
 *
 * Built with the assistance of Claude (Anthropic) — https://claude.ai
 *
 *   const worker = new Worker('upscalerOrchestrator.ww.js'); // NOT { type: 'module' }
 *
 * ── Protocol ────────────────────────────────────────────────────────────────
 * Request:   { action: 'setup' | 'render', requestId?: any, ...params }
 * Response:  { action, requestId, status: 'success' | 'error', ...payload }
 *            on error: { ..., status: 'error', error: { code, message, details? } }
 *
 * ── action = 'setup' ────────────────────────────────────────────────────────
 * Params (all optional):
 *   upscalerUrl    : string | string[]   local path(s) of upscaler.min.js (UMD)
 *   tfjsUrl        : string | string[]   local path(s) of tf.min.js
 *                                         (ignored if `tf` is already present in the worker)
 *   useCdnFallback : boolean (default true) try the CDNs after the given paths
 *   upscalerVersion: string (default '1.0.0-beta.19') npm version/range/tag for the CDNs
 *   tfjsVersion    : string (default '4.11.0')        npm version/range/tag for the CDNs
 *                    Versions apply only to CDN URLs, not to local paths.
 *
 * Relative paths are resolved against the worker URL.
 * UpscalerJS (UMD) requires TensorFlow.js as the global `tf`: it is loaded first.
 *
 * Setup also returns availableModels (accepted names) and, if already done, loadedModels.
 *
 * ── action = 'render' ───────────────────────────────────────────────────────
 * A render can be sent right after creating the worker, without a prior 'setup':
 * the setup runs transparently first (see `setup` below and the 'setup' phase message).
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
 *   setup          object (optional): same params as action 'setup', used only if the
 *                  setup has not been done yet; ignored otherwise
 *
 * Success response:
 *   { status: 'success', image: string | Blob, width, height, mimeType, bytes,
 *     steps: [{ index, model, inputSize, outputSize, ms }], setupMs, totalMs }
 *   setupMs is 0 when the setup was already done; totalMs includes setupMs.
 * Intermediate messages:
 *   - only when the render triggered the setup, always sent, once:
 *     { status: 'progress', phase: 'setup', alreadyLoaded: false, sources, requestedVersions,
 *       availableModels, tfVersion, failedAttempts, setupMs }
 *   - only with reportProgress:
 *     { status: 'progress', phase: 'render', step, totalSteps, model, progress: 0..1 }
 * If the implicit setup fails, the render ends with a final error message
 * (code from the setup, e.g. IMPORT_FAILED) and details.phase = 'setup'.
 *
 * Render requests run one at a time (queue), so GPU memory usage does not overlap.
 *
 * Error codes:
 *   INVALID_MESSAGE        message is not an object
 *   MISSING_ACTION         action property missing/empty
 *   INVALID_ACTION         action not allowed
 *   INVALID_PARAMS         wrong parameter types or invalid URLs (details.index for operations)
 *   UNSUPPORTED_WORKER     worker created as a module (importScripts unavailable)
 *   UNSUPPORTED_ENV        APIs missing in the worker (OffscreenCanvas, createImageBitmap, ImageData)
 *   IMPORT_FAILED          no source could be loaded; details.attempts holds the diagnosis
 *                          (details.phase = 'setup' when raised by an implicit setup)
 *   IMAGE_DECODE_FAILED    input image could not be downloaded/decoded
 *   MODEL_LOAD_FAILED      model UMD script not loaded (details.attempts)
 *   RENDER_FAILED          error during an operation (details.step, details.model)
 *   OUTPUT_ENCODE_FAILED   error while encoding the final image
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

const ALLOWED_ACTIONS = Object.freeze(["setup", "render"]);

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
	models: new Map(), // model key -> { definition, url }
	upscalers: new Map(), // model key -> Upscaler instance
	renderQueue: Promise.resolve(), // serializes renders
};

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
	self.postMessage({ action, requestId, ...payload });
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
	state.ready = true;

	return {
		sources: state.sources,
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

async function handleSetup(params, requestId) {
	if (state.ready) {
		reply("setup", requestId, {
			status: "success",
			alreadyLoaded: true,
			sources: state.sources,
			availableModels: Object.keys(MODEL_REGISTRY),
			loadedModels: [...state.models.keys()],
		});
		return;
	}
	const result = await ensureSetup(params);
	reply("setup", requestId, {
		status: "success",
		alreadyLoaded: false,
		...result,
	});
}

// ─── Render: validation ─────────────────────────────────────────────────────

function isPositiveInt(n) {
	return Number.isInteger(n) && n > 0;
}
function isNonNegativeInt(n) {
	return Number.isInteger(n) && n >= 0;
}

/** Validates a single operation and fills in the defaults. */
function normalizeOperation(raw, index) {
	const fail = (message) => {
		throw new OrchestratorError("INVALID_PARAMS", message, { index });
	};

	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		fail(`operations[${index}] must be an object`);
	}
	const op = { ...DEFAULT_OPERATION, ...raw };

	// Model: registered name or { urls, global }
	let modelSpec;
	if (typeof op.model === "string") {
		const name = resolveModelName(op.model);
		const entry = name && MODEL_REGISTRY[name];
		if (!entry)
			fail(`operations[${index}].model: model "${op.model}" is not registered`);
		const version = normalizeVersion(
			op.modelVersion,
			`operations[${index}].modelVersion`,
			entry.version,
		);
		modelSpec = {
			key: `${name}@${version}`,
			label: name,
			urls: [
				`https://cdn.jsdelivr.net/npm/${entry.pkg}@${version}/${entry.file}`,
				`https://unpkg.com/${entry.pkg}@${version}/${entry.file}`,
			],
			globals: entry.globals,
		};
	} else if (
		op.model &&
		typeof op.model === "object" &&
		!Array.isArray(op.model)
	) {
		const { urls, global } = op.model;
		if (typeof global !== "string" || !/^[A-Za-z_$][\w$]*$/.test(global)) {
			fail(`operations[${index}].model.global must be a valid JS identifier`);
		}
		const list = normalizeUrls(urls, `operations[${index}].model.urls`);
		if (list.length === 0) fail(`operations[${index}].model.urls is required`);
		modelSpec = {
			key: `custom:${global}:${list.join("|")}`,
			label: global,
			urls: list,
			globals: [global],
		};
	} else {
		fail(`operations[${index}].model must be a string or { urls, global }`);
	}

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

async function getUpscaler(modelSpec) {
	const cached = state.upscalers.get(modelSpec.key);
	if (cached) return cached;

	let definition;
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
		definition = loaded.value;
		state.models.set(modelSpec.key, { definition, url: loaded.url });
	} catch (err) {
		if (err instanceof OrchestratorError && err.code === "IMPORT_FAILED") {
			throw new OrchestratorError("MODEL_LOAD_FAILED", err.message, {
				model: modelSpec.label,
				...err.details,
			});
		}
		throw err;
	}

	const upscaler = new state.UpscalerCtor({ model: definition });
	state.upscalers.set(modelSpec.key, upscaler);
	return upscaler;
}

// ─── Render: execution ──────────────────────────────────────────────────────

async function doRender(opts, requestId, setupMs) {
	const tf = self.tf;

	const t0 = performance.now();
	const imageData = await toImageData(opts.image);

	// Preload all models before starting: network errors surface immediately
	const upscalers = [];
	for (const op of opts.operations) upscalers.push(await getUpscaler(op.model));

	let current = tf.browser.fromPixels(imageData, 3); // int32 [h, w, 3], 0..255
	const steps = [];

	try {
		for (let i = 0; i < opts.operations.length; i++) {
			const op = opts.operations[i];
			const upscaler = upscalers[i];
			const inputSize = { width: current.shape[1], height: current.shape[0] };
			const ts = performance.now();

			const execOptions = { output: "tensor" };
			if (op.patchSize !== null) {
				execOptions.patchSize = op.patchSize;
				execOptions.padding = op.padding;
				if (opts.reportProgress) {
					execOptions.progress = (rate) => {
						reply("render", requestId, {
							status: "progress",
							phase: "render",
							step: i,
							totalSteps: opts.operations.length,
							model: op.model.label,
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
			} catch (err) {
				throw new OrchestratorError(
					"RENDER_FAILED",
					`Operation ${i} (${op.model.label}) failed: ${err?.message ? err.message : err}`,
					{ step: i, model: op.model.label },
				);
			}
			if (!next || typeof next.dispose !== "function") {
				throw new OrchestratorError(
					"RENDER_FAILED",
					`Operation ${i} (${op.model.label}) did not return a tensor`,
					{ step: i, model: op.model.label },
				);
			}

			current.dispose();
			current = next;
			steps.push({
				index: i,
				model: op.model.label,
				inputSize,
				outputSize: {
					width: current.shape[current.rank - 2],
					height: current.shape[current.rank - 3],
				},
				ms: Math.round(performance.now() - ts),
			});
		}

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
				`Image encoding failed: ${err.message}`,
			);
		}

		const image =
			opts.outputFormat === "blob"
				? encoded.blob
				: await blobToDataURL(encoded.blob);
		reply("render", requestId, {
			status: "success",
			image,
			width: encoded.width,
			height: encoded.height,
			mimeType: encoded.blob.type,
			// size of the encoded image file; a data URL string is ~4/3 larger (base64)
			bytes: encoded.blob.size,
			steps,
			setupMs,
			totalMs: Math.round(performance.now() - t0) + setupMs,
		});
	} finally {
		if (current && !current.isDisposed) current.dispose();
	}
}

/**
 * Implicit setup for a render sent before any 'setup': waits for the shared setup,
 * reports it as a 'setup' phase progress message and tags failures with phase 'setup'.
 * @returns {Promise<number>} setup duration in ms
 */
async function setupForRender(setupParams, requestId) {
	const ts = performance.now();
	let result;
	try {
		result = await ensureSetup(setupParams);
	} catch (err) {
		const isKnown = err instanceof OrchestratorError;
		throw new OrchestratorError(
			isKnown ? err.code : "UNEXPECTED_ERROR",
			err?.message ? err.message : String(err),
			{ ...(isKnown && err.details ? err.details : {}), phase: "setup" },
		);
	}
	const setupMs = Math.round(performance.now() - ts);
	reply("render", requestId, {
		status: "progress",
		phase: "setup",
		alreadyLoaded: false,
		...result,
		setupMs,
	});
	return setupMs;
}

async function handleRender(params, requestId) {
	// Validate immediately, before any download and before entering the queue
	const opts = normalizeRenderParams(params);
	assertImageEnv();
	// Setup on demand: done once, shared by concurrent renders
	const setupMs = state.ready ? 0 : await setupForRender(opts.setup, requestId);
	// Queue: one render at a time; a failed render does not block the next ones
	const job = state.renderQueue.then(() => doRender(opts, requestId, setupMs));
	state.renderQueue = job.catch(() => {});
	await job;
}

const HANDLERS = Object.freeze({ setup: handleSetup, render: handleRender });

// ─── Dispatcher ─────────────────────────────────────────────────────────────

self.addEventListener("message", async (event) => {
	const msg = event.data;
	const requestId = msg && typeof msg === "object" ? msg.requestId : undefined;
	const action = msg && typeof msg === "object" ? msg.action : undefined;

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
		await HANDLERS[action](msg, requestId);
	} catch (err) {
		replyError(typeof action === "string" ? action : null, requestId, err);
	}
});

// Uncaught errors: reported to the main thread instead of staying silent
self.addEventListener("unhandledrejection", (event) => {
	replyError(null, undefined, event.reason || new Error("unhandled rejection"));
});
