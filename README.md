# UpscalerJS-Orchestrator


A Web Worker that runs [UpscalerJS](https://upscalerjs.com) off the main thread: it loads the library (and [TensorFlow.js](https://www.tensorflow.org/js)) from local paths or CDNs, applies a configurable **sequence of operations** to an image (upscaling, deblurring, denoising, …) and returns the result ready for `img.src`.

- Cascading fallback loading: given paths → jsDelivr → unpkg
- 25 models (all those at [upscalerjs.com/models](https://upscalerjs.com/models)), downloaded **only when used** and then cached
- Chained operations with no intermediate conversions (tensor → tensor)
- `render` can be sent right away: if needed, the setup runs transparently first
- Optional model preloading (script and weights), shared with the renders that need them
- Renders serialized in a queue, optional progress messages
- Cancellation of renders and probes, also while a render is running (`cancel`)
- Stop or continue when an operation fails; GPU out-of-memory and similar unrecoverable errors always stop
- Optional console logging of every message, with images replaced by a short description
- Device probe (capabilities and per-model benchmarks) with recommendations, optional automatic `patchSize`/`padding` and output size limit
- Structured errors with code and diagnosis (network/CORS, HTTP, script)

**Version:** 0.1.0, returned as `orchestratorVersion` by `setup` and `probe`.

**Live demo:** [gpizzimenti.github.io/UpScalerJS-Orchestrator/demo](https://gpizzimenti.github.io/UpScalerJS-Orchestrator/demo/) — see [Demo](#demo).

## Contents

- [Requirements](#requirements)
- [Protocol](#protocol)
- [Actions](#actions)
  - [`setup` — parameters](#setup--parameters)
    - [Preloading and renders](#preloading-and-renders)
  - [`render` — parameters](#render--parameters)
    - [`operation` object](#operation-object)
    - [Render without setup](#render-without-setup)
  - [`probe` — parameters](#probe--parameters)
    - [Report persistence](#report-persistence)
  - [`cancel` — parameters](#cancel--parameters)
- [Models](#models)
- [Auto configuration and output limit](#auto-configuration-and-output-limit)
- [Failure handling](#failure-handling)
- [Logging](#logging)
- [Error codes](#error-codes)
  - [Load diagnosis (`details.attempts[]`)](#load-diagnosis-detailsattempts)
- [Examples](#examples)
  - [Promise helper for request/response](#promise-helper-for-requestresponse)
  - [Render without setup](#render-without-setup-1)
  - [Setup from CDN (default)](#setup-from-cdn-default)
  - [Setup with local copies and CDN as backup](#setup-with-local-copies-and-cdn-as-backup)
  - [Local-only setup, no CDN](#local-only-setup-no-cdn)
  - [Setup with specific versions](#setup-with-specific-versions)
  - [Setup with model preloading](#setup-with-model-preloading)
  - [Setup with logging](#setup-with-logging)
  - [Render: 2× upscaling and deblurring, result in an `<img>`](#render-2-upscaling-and-deblurring-result-in-an-img)
  - [Render from a user file, Blob output as WebP](#render-from-a-user-file-blob-output-as-webp)
  - [Render with a progress bar](#render-with-a-progress-bar)
  - [Cancel a render](#cancel-a-render)
  - [Custom UMD model](#custom-umd-model)
  - [Probe the device](#probe-the-device)
  - [Probe, then render with the recommended settings](#probe-then-render-with-the-recommended-settings)
  - [Render with automatic configuration](#render-with-automatic-configuration)
  - [Output size limit](#output-size-limit)
  - [Continue when an operation fails](#continue-when-an-operation-fails)
  - [Error handling](#error-handling)
- [Demo](#demo)
- [Notes](#notes)
- [Credits & Acknowledgments](#credits--acknowledgments)

## Requirements

- **Classic worker**: must be created **without** `{ type: 'module' }` (it uses `importScripts`).
- A browser where `OffscreenCanvas`, `createImageBitmap` and `ImageData` are available in workers.
- Network access to the CDNs (or local copies of the UMD scripts).

```js
const worker = new Worker('upscalerOrchestrator.ww.js'); // NOT { type: 'module' }
```

## Protocol

Every message sent with `postMessage` is an object with an `action` property.

**Request**

```js
{ action: 'setup' | 'render' | 'probe' | 'cancel', requestId?: any, ...params }
```

**Response**

```js
{ action, requestId, status: 'success' | 'error' | 'progress', ...payload }
// error:
{ action, requestId, status: 'error', error: { code, message, details? } }
```

`requestId` is optional and echoed back unchanged: use it to match responses to requests.

## Actions

| action   | Description |
|----------|-------------|
| `setup`  | Loads TensorFlow.js and UpscalerJS, applies the configuration (`log`, `stopWhenFails`, `autoConfig`, `maxOutputPixels`, `targetTileMs`, `persistProbe`) and preloads models (`preloadModels`). Can be sent more than once: the libraries are loaded only the first time (`alreadyLoaded: true` afterwards), while configuration and preloading are processed every time. Optional: useful to preload libraries and models (e.g. at page load) so the first render is faster. |
| `render` | Applies the `operations` to the image in order and returns the result. If the setup has not been done yet, it runs it first (see [Render without setup](#render-without-setup)). |
| `probe`  | Inspects the device (capabilities, optional per-model benchmark) and returns a report with recommendations, kept in cache. Runs the setup first if needed. See [`probe` — parameters](#probe--parameters). |
| `cancel` | Stops a `render` or `probe` (or all of them), also while a render is running. See [`cancel` — parameters](#cancel--parameters). |

Any other `action` value returns `INVALID_ACTION`; a message without `action` returns `MISSING_ACTION`.

### `setup` — parameters

All optional. They fall into three groups that behave differently when `setup` is sent more than once.

| Parameter | Group | Type | Default | Description |
|-----------|-------|------|---------|-------------|
| `upscalerUrl` | loading | `string \| string[]` | — | Path(s) of `upscaler.min.js` (UMD build). Tried in order, before the CDNs. Relative paths are resolved against the worker URL. |
| `tfjsUrl` | loading | `string \| string[]` | — | Path(s) of `tf.min.js`. Ignored if `tf` is already present in the worker. |
| `useCdnFallback` | loading | `boolean` | `true` | After the given paths, try jsDelivr and unpkg. With `false` only the given paths are used. |
| `upscalerVersion` | loading | `string` | `'1.0.0-beta.19'` | npm version, range or tag for the UpscalerJS CDN URLs (e.g. `'1.0.0-beta.19'`, `'^1.0.0-beta.19'`, `'latest'`). |
| `tfjsVersion` | loading | `string` | `'4.11.0'` | npm version, range or tag for the TensorFlow.js CDN URLs. |
| `log` | configuration | `boolean` | `false` | Logs every received and sent message to the console (see [Logging](#logging)). |
| `stopWhenFails` | configuration | `boolean` | `true` | `true`: a failed operation ends the render. `false`: the failed operation is skipped and the next one continues. Can be overridden per render. See [Failure handling](#failure-handling). |
| `autoConfig` | configuration | `boolean` | `false` | Renders fill the `patchSize`/`padding` they do not set from the probe benchmarks and apply the estimated output limit. Can be overridden per render. See [Auto configuration and output limit](#auto-configuration-and-output-limit). |
| `maxOutputPixels` | configuration | `number \| null` | `null` | Explicit limit on the output size (width × height); always applied. `null` = no explicit limit. Can be overridden per render. |
| `targetTileMs` | configuration | `number` | `100` | Target time per tile used to recommend `patchSize` (by `autoConfig` and by default in `probe`, which can override it per request). |
| `persistProbe` | configuration | `boolean` | `true` | Keeps the probe report in IndexedDB across sessions (see [Report persistence](#report-persistence)). `false`: the saved report is neither used nor updated. |
| `preloadModels` | preload | `(string \| object)[]` | — | Models to load and cache before answering: registered names, `{ model, modelVersion }` or custom `{ urls, global }`. Empty or `null`: models are loaded on demand by the renders that use them. |

- **Loading** parameters are used only by the first successful setup and ignored afterwards.
- **Configuration** parameters are applied by every setup; an omitted parameter keeps its current value.
- **`preloadModels`** is processed by every setup, so more models can be preloaded later.

All parameters are validated before anything is downloaded. Versions apply **only** to CDN URLs, not to local paths. The defaults are aligned: `upscaler@1.0.0-beta.19` declares the peerDependency `@tensorflow/tfjs ~4.11.0`.

**Success response**

| Field | Description |
|-------|-------------|
| `orchestratorVersion` | version of the worker (e.g. `'0.1.0'`), to check which build a page is talking to |
| `alreadyLoaded` | `true` if the libraries had already been loaded by a previous setup |
| `sources` | `{ tfjs, upscaler }`: URLs actually loaded (`tfjs: 'preloaded'` if already present) |
| `availableModels` | model names usable in `render` |
| `config` | current configuration: `{ log, stopWhenFails, autoConfig, maxOutputPixels, targetTileMs, persistProbe }` |
| `cancelGranularity` | `'tile'` or `'operation'`: how soon a running render stops on `cancel` (see [`cancel` — parameters](#cancel--parameters)) |
| `loadedModels` | models whose weights are loaded and cached (`name@version`) |
| `preload` | only when `preloadModels` is given: `{ loaded: [names], failed: [{ model, error: { code, message, details } }] }` |
| `requestedVersions` | `{ upscaler, tfjs }` used for the CDNs (`null` with `useCdnFallback: false`); only when the libraries are loaded now |
| `tfVersion` | loaded TensorFlow.js version; only when the libraries are loaded now |
| `failedAttempts` | sources that failed before the successful one (shows whether the fallback kicked in); only when the libraries are loaded now |

A preload that fails for some models does **not** fail the setup: the failures are listed in `preload.failed` and those models are retried when a render needs them.

#### Preloading and renders

Preloading downloads the model script **and its weights**. A render waits for the libraries and only for the models it uses: if one of them is still being preloaded, the render waits for that same download instead of starting another one. Renders do not wait for preloads of models they do not use.

### `render` — parameters

| Parameter | Type | Required | Default | Values / notes |
|-----------|------|:---:|---------|----------------|
| `image` | `ImageBitmap \| ImageData \| Blob \| File \| string` | ✔ | — | `ImageBitmap` recommended (transferred without copying). `string` = URL or data URL, downloaded with `fetch` (cross-origin requires CORS; relative URLs are resolved against the **worker** URL, not the page). |
| `operations` | `object[]` | ✔ | — | Non-empty array, executed in the given order. See the next table. |
| `outputFormat` | `string` | | `'dataURL'` | `'dataURL'` (assignable to `img.src`) \| `'blob'` |
| `outputType` | `string` | | `'image/png'` | Any `image/*` MIME type supported by `OffscreenCanvas.convertToBlob` (`image/png`, `image/jpeg`, `image/webp`) |
| `outputQuality` | `number` | | — | `0`…`1`, only for `image/jpeg` and `image/webp` |
| `reportProgress` | `boolean` | | `false` | Sends intermediate messages with `status: 'progress'` and `phase: 'render'` (only for operations with `patchSize`) |
| `stopWhenFails` | `boolean` | | setup configuration (`true`) | Overrides `stopWhenFails` for this render only. See [Failure handling](#failure-handling). |
| `autoConfig` | `boolean` | | setup configuration (`false`) | Overrides `autoConfig` for this render only. |
| `maxOutputPixels` | `number \| null` | | — | Output limit for this render only; overrides the setup value and the estimate. `null` disables any limit for this render. |
| `setup` | `object` | | `{}` | Same parameters as the [`setup` action](#setup--parameters), including `log`, `stopWhenFails`, `autoConfig`, `maxOutputPixels` and `preloadModels`. Used only if the setup has not been done yet, ignored otherwise. Validated before any download. |

#### `operation` object

| Property | Type | Default | Values / notes |
|----------|------|---------|----------------|
| `model` | `string \| { urls, global }` | `'ESRGANSlim2x'` | Name of a [registered model](#models), or a custom UMD model: `{ urls: string \| string[], global: 'GlobalName' }` |
| `modelVersion` | `string` | registry version | Overrides the npm version used for the model's CDN URLs |
| `patchSize` | `number \| null` | `64` | Integer > 0: process in tiles (less memory, responsive UI). `null` = whole image at once. For MAXIM models use multiples of 64. |
| `padding` | `number` | `4` | Integer ≥ 0 and < `patchSize / 2`; reduces artifacts at tile edges |

Omitted properties take their default, so `{}` is equivalent to `{ model: 'ESRGANSlim2x', patchSize: 64, padding: 4 }`.

**Success response**

| Field | Description |
|-------|-------------|
| `image` | data URL (`string`) or `Blob`, depending on `outputFormat` |
| `width`, `height` | final size in pixels |
| `mimeType` | actual MIME type of the produced image |
| `bytes` | size in bytes of the encoded image (same as `Blob.size`). With `outputFormat: 'dataURL'` it is the size of the image file, not of the data URL string, which is about 4/3 larger because of the base64 encoding |
| `steps` | `[{ index, model, status, patchSize, padding, auto?, inputSize: {width,height}, outputSize?: {width,height}, error?: {code,message}, ms }]`; `status` is `'done'` or `'failed'` (`error` only on failed steps); `patchSize`/`padding` are the values actually used, `auto: true` when `autoConfig` filled at least one of them |
| `failedSteps` | number of failed operations; can be > 0 only with `stopWhenFails: false` |
| `partial` | `true` when `failedSteps > 0`: the image is the result of the operations that succeeded |
| `autoConfig` | only when `autoConfig` is active: `{ tier, maxOutputPixels, targetTileMs, probeFromCache, benchmarked }` (`benchmarked`: models measured during this render) |
| `outputLimit` | only when a limit applies: `{ maxOutputPixels, source, checked, expected?, reason? }`; `source` is `'render'`, `'setup'` or `'auto'`; `checked: false` with a `reason` when a scale factor is unknown |
| `setupMs` | duration of the implicit setup; `0` if the setup was already done |
| `totalMs` | total duration, including setup, decoding and encoding |

**Progress messages**

Every `progress` message has a `phase` property:

```js
// phase 'setup': only when this render triggered the setup; always sent, once, before the render starts
// same content as the setup action response (including config, loadedModels and preload), plus setupMs
{ action: 'render', requestId, status: 'progress', phase: 'setup',
  orchestratorVersion, alreadyLoaded: false, sources, availableModels, config, loadedModels, preload?,
  requestedVersions, tfVersion, failedAttempts, setupMs }

// phase 'render': only with reportProgress: true
{ action: 'render', requestId, status: 'progress', phase: 'render', step, totalSteps, model, progress /* 0..1 */ }
```

#### Render without setup

A `render` can be the first message sent to the worker:

1. the render parameters are validated (an invalid request fails with `INVALID_PARAMS` without downloading anything);
2. the setup runs with the parameters in `setup` (or the defaults), including the configuration and any `preloadModels` (the render waits for that preload too);
3. on success a `progress` message with `phase: 'setup'` is sent, with the same content as the `setup` action response, then the render continues;
4. on failure the render ends with a final `error` message carrying the setup error code (e.g. `IMPORT_FAILED`) and `details.phase: 'setup'`; a later request retries the setup from scratch.

Concurrent renders sent before the setup completes share a single setup: the libraries are downloaded once, and each render receives its own `phase: 'setup'` message.

### `probe` — parameters

All optional.

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `benchmark` | `boolean` | `false` | Times one 64×64 tile for each model in `models` (downloads the models if needed). Without it the report contains only the capabilities. |
| `models` | `(string \| object)[]` | loaded models, else `['ESRGANSlim2x']` | Models to benchmark, in the same forms as `preloadModels`. |
| `refresh` | `boolean` | `false` | Recomputes capabilities and benchmarks instead of returning the cached report. |
| `targetTileMs` | `number` | setup configuration (`100`) | Target time per tile for the recommendations of this report only (`recommendations.targetTileMs`); the configuration used by `autoConfig` does not change. Recommendations are recomputed from the cached benchmarks, so a different target never re-runs the measurements. |
| `setup` | `object` | `{}` | Parameters for an implicit setup, as for `render`. |

The report is kept in the worker: later probes return it (`fromCache: true`) and add only the benchmarks still missing. Benchmarks run in the render queue, so they never overlap a render on the GPU. The first run of a model includes shader compilation, so the **second** run is measured.

**Success response**

| Field | Description |
|-------|-------------|
| `orchestratorVersion` | version of the worker, as in the `setup` response |
| `capabilities` | `{ backend, webgl, webgpu, hardwareConcurrency, deviceMemory, gpuRenderer }`: TensorFlow.js backend (`'webgl'`, `'cpu'`, …); `webgl: { version, maxTextureSize, float32Render }` (WebGL backend only); `webgpu: { available, adapter, limits }` when the browser exposes WebGPU; `deviceMemory` exists only in Chromium browsers and is approximate (max 8); `gpuRenderer` may be masked by the browser |
| `benchmarks` | `{ [model]: { model, key, tileSize: 64, msPerTile, firstRunMs, measuredAt } }`, or `error: { code, message }` when the benchmark failed |
| `recommendations` | `{ tier, maxOutputPixels, targetTileMs, models: { [model]: { patchSize, padding, estimatedTileMs } }, discouraged: [{ model, reason }] }` (see [Auto configuration and output limit](#auto-configuration-and-output-limit)) |
| `probedAt` | ISO date of the capabilities collection |
| `fromCache` | `true` when nothing was computed by this call |
| `source` | `'computed'` (something was computed now), `'memory'` (cached report of this worker) or `'storage'` (report of a previous session, first use) |
| `persisted` | `true` when the report is saved in IndexedDB |
| `savedAt` | ISO date of the last save, when persisted |
| `storedReportDiscarded` | only once, when a saved report could not be reused: the reason (e.g. `gpuRenderer changed (…)`, `older than 30 days`) |
| `storageError` | only when saving failed (e.g. IndexedDB unavailable in private browsing): the error message; the worker keeps working in memory |
| `setupMs` | duration of the implicit setup; `0` if the setup was already done |

`gpuRenderer` identifies the graphics card and is commonly used for fingerprinting: avoid sending it to a server. With persistence on, it is also stored in IndexedDB: it never leaves the device, but any script of the same site can read it.

#### Report persistence

Unless `persistProbe` is `false`, the report is kept in **IndexedDB** (database `upscalerOrchestrator`), so a new session (page reload, new worker) does not need to benchmark the models again:

- **Load:** the saved report is read when the worker starts and validated on first use (first `probe`, or first render with `autoConfig`), when TensorFlow.js is loaded. It is discarded, and the reason reported once in `storedReportDiscarded`, if it is older than 30 days or if the TensorFlow.js backend, the TensorFlow.js version or the GPU renderer differ (e.g. another browser profile, an external monitor on a dual-GPU laptop, a different `tfjsVersion`). Model versions are already part of each benchmark key.
- **Save:** whenever the report changes: first probe, `refresh: true`, new models benchmarked by `probe`, benchmarks measured by `autoConfig` during a render. Failed benchmarks are kept in memory but not saved, so they are measured again in the next session.
- **Scope:** IndexedDB is shared by all pages of the same site: two open tabs may overwrite each other's report, the last save wins.
- **Unavailable storage** (private browsing, strict privacy settings): no error, the report lives in memory only (`persisted: false`, `storageError`).
- **Opt out:** `persistProbe: false` in `setup`; `refresh: true` overwrites the saved report.

### `cancel` — parameters

Stops `render` and `probe` requests. It is processed at once, also while a render is running, and does not need the setup. Exactly one of the two parameters is required:

| Parameter | Type | Description |
|-----------|------|-------------|
| `target` | `any` | `requestId` of the request to cancel. Requests sent without a `requestId` can only be cancelled with `all`. |
| `all` | `boolean` | `true`: cancels every `render` and `probe` not answered yet (running and queued). |

**Success response**, always sent, also when nothing matched, and before the errors of the cancelled requests:

```js
{ action: 'cancel', requestId, status: 'success', cancelled: [{ requestId, action, stage }] }
```

The cancelled request ends with the error `CANCELLED` (`details.stage`). How soon depends on the stage it was in:

| `stage` | What happens |
|---------|--------------|
| `setup` | Implicit setup in progress: answered at once. The setup itself cannot be stopped: it goes on in the background and the next request uses it. |
| `queued` | Waiting for a previous render or probe: answered at once, it never runs. |
| `loading` | Decoding the image or downloading models: answered at once. A model download goes on in the background and stays cached. |
| `running` | Processing: stops at the next check, then answers. `details` adds `step`, `model`, `completedSteps` and `steps`, as for a failure. No image is returned. |
| `encoding` | The image is being encoded: it is discarded when encoding ends. |

**How soon a running render stops** is given by `cancelGranularity` in the setup response:

- `'tile'` (normally): between two tiles of an operation. UpscalerJS checks for a cancellation between tiles only after awaiting `tf.nextFrame()`, which waits for an animation frame (about 16 ms) every time; the worker replaces `tf.nextFrame` with a function that lets pending messages in at most every 20 ms, at a negligible cost.
- `'operation'`: between two operations, when `tf.nextFrame` cannot be replaced (e.g. a TensorFlow.js build that exports it read-only).

An operation with `patchSize: null` is processed in a single step and cannot be interrupted: the render stops after it. A cancelled `probe` keeps the benchmarks measured so far, in memory and in storage, and lists them in `details.benchmarked`. A `setup` cannot be cancelled. To stop everything at once, terminate the worker (the loaded models are lost).

## Models

The name to use in `model` is the global name of the UMD build. It is also accepted with the `UpscalerJS` prefix (e.g. `'UpscalerJSMaximDeblurring'`); `'default'` is equivalent to `'DefaultUpscalerJSModel'`.

| Category | npm package | Version | `model` names | Scale |
|----------|-------------|---------|---------------|-------|
| Upscaling | `@upscalerjs/esrgan-slim` | 1.0.0 | `ESRGANSlim2x`, `ESRGANSlim3x`, `ESRGANSlim4x`, `ESRGANSlim8x` | 2× 3× 4× 8× |
| Upscaling | `@upscalerjs/esrgan-medium` | 1.0.0 | `ESRGANMedium2x`, `ESRGANMedium3x`, `ESRGANMedium4x`, `ESRGANMedium8x` | 2× 3× 4× 8× |
| Upscaling | `@upscalerjs/esrgan-thick` | 1.0.0 | `ESRGANThick2x`, `ESRGANThick3x`, `ESRGANThick4x`, `ESRGANThick8x` | 2× 3× 4× 8× |
| Upscaling | `@upscalerjs/esrgan-legacy` | 1.0.0 | `ESRGANLegacyDiv2kX2`, `ESRGANLegacyDiv2kX3`, `ESRGANLegacyDiv2kX4` | 2× 3× 4× |
| Upscaling | `@upscalerjs/esrgan-legacy` | 1.0.0 | `ESRGANLegacyPSNRSmall`, `ESRGANLegacyGANS` | not verified |
| Upscaling | `@upscalerjs/default-model` | 1.0.0 | `DefaultUpscalerJSModel` | not verified |
| Deblurring | `@upscalerjs/maxim-deblurring` | 0.1.0 | `MaximDeblurring` | 1× |
| Dehazing | `@upscalerjs/maxim-dehazing-indoor` | 0.1.0 | `MaximDehazingIndoor` | 1× |
| Dehazing | `@upscalerjs/maxim-dehazing-outdoor` | 0.1.0 | `MaximDehazingOutdoor` | 1× |
| Denoising | `@upscalerjs/maxim-denoising` | 0.1.0 | `MaximDenoising` | 1× |
| Deraining | `@upscalerjs/maxim-deraining` | 0.1.0 | `MaximDeraining` | 1× |
| Low light | `@upscalerjs/maxim-enhancement` | 0.1.0 | `MaximEnhancement` | 1× |
| Retouching | `@upscalerjs/maxim-retouching` | 0.1.0 | `MaximRetouching` | 1× |

A model's script and weights are downloaded the first time an operation requests it (or when it is preloaded with `preloadModels`) and stay cached for later renders. The first render with a model that was not preloaded is therefore slower.

## Auto configuration and output limit

**`autoConfig`** (in `setup`, or per render) lets the worker choose what the caller did not set:

- `patchSize` and/or `padding` of each operation that does not set them, from the benchmark of its model. Models without a benchmark are measured during the render (one 64×64 tile, run twice), and the result is cached;
- the estimated output limit (`recommendations.maxOutputPixels`), unless an explicit limit is set.

It **never changes the model** of an operation: what to do is the caller's choice, the device only affects how. Without `autoConfig` nothing changes: omitted values take the defaults (`patchSize: 64`, `padding: 4`). The capabilities are collected once (the cached probe is reused), and `steps[].auto` marks the operations that were configured automatically.

**Output limit.** When a limit applies, the expected output size is computed from the scale factors of the operations (from the model registry, else from the model definition) after loading the models and **before any processing**: if it is exceeded, the render ends with `OUTPUT_TOO_LARGE` and nothing is executed. If a scale factor is unknown (e.g. `ESRGANLegacyPSNRSmall`, some custom models), the check is skipped and `outputLimit.reason` says why.

| Limit source | Applied |
|--------------|---------|
| `maxOutputPixels` of the render | always; `null` disables any limit for that render |
| `maxOutputPixels` of the setup | always, unless the render sets its own |
| `recommendations.maxOutputPixels` | only with `autoConfig`, when no explicit limit is set |

**Recommendation rules.** These are **heuristics**: the thresholds are starting values, to be calibrated on real devices.

| Item | Rule |
|------|------|
| `tier` | `cpu` when the backend is not WebGL/WebGPU; `gpu-high` with `deviceMemory` ≥ 8 GB and a max texture ≥ 16384 (or a WebGPU buffer ≥ 1 GB); otherwise `gpu-low` (also when `deviceMemory` is unknown) |
| `maxOutputPixels` | `cpu` 2 MP, `gpu-low` 8 MP, `gpu-high` 33 MP (about 8K), capped at max texture² |
| `patchSize` | the largest of 64, 128, 192, 256 whose estimated time fits `targetTileMs` (time assumed proportional to the tile area: `msPerTile × (patchSize / 64)²`); 64 when even that is slower |
| `padding` | `patchSize / 16`, at least 2 and always less than `patchSize / 2` (64 → 4, 128 → 8, 256 → 16) |
| `discouraged` | without a GPU: MAXIM and thick ESRGAN models; except on `gpu-high`: 8× variants; any benchmarked model slower than `targetTileMs` per 64 px tile |

The probe never tests memory by allocating until it fails: that could lose the GPU context or crash the tab.

## Failure handling

**When an operation fails** (its model cannot be loaded, or the model throws while processing):

| `stopWhenFails` | Behavior |
|-----------------|----------|
| `true` (default) | The render ends with an error (`RENDER_FAILED`, or `MODEL_LOAD_FAILED` when a model cannot be loaded). The message says which operations were skipped; `details` holds `step`, `model`, `cause` (`'model_load'` or `'execution'`), `completedSteps`, `skippedSteps` and `steps`. Models are loaded before any processing, so a model that cannot be loaded stops the render before any work is done. |
| `false` | The failed operation is skipped and the next one receives the last image produced (or the original). The render answers `success` with `partial: true`, `failedSteps` and the failed entries in `steps` (`status: 'failed'`, `error`). If **all** operations fail, the render ends with `RENDER_FAILED`. |

**Unrecoverable errors always stop the render**, whatever the value of `stopWhenFails`. The error carries `details.unrecoverable: true`, a `details.reason` and a message that says so:

| `reason` | Recognized from | `recreateWorker` |
|----------|-----------------|:---:|
| `gpu_out_of_memory` | `WebGL Error: OUT_OF_MEMORY`, "out of memory" / OOM errors (WebGL, WebGPU) | `false` |
| `gpu_context_lost` | WebGL context lost (checked directly on the tfjs WebGL backend, or `CONTEXT_LOST_WEBGL` in the message) | `true` |
| `gpu_limit_exceeded` | `Requested texture size … greater than WebGL maximum` | `false` |
| `backend_error` | shader compilation failures, WebGL disabled or unsupported | `false` |
| `out_of_memory` | `RangeError: Array buffer allocation failed` (main memory) | `false` |

- After `gpu_out_of_memory` the worker keeps working: a later render with a smaller image or a lighter model can succeed.
- After `gpu_context_lost` the worker cannot be used anymore: every later request answers `WORKER_UNUSABLE`. Terminate it and create a new one (see [Error handling](#error-handling)).
- Detection is **heuristic**: TensorFlow.js does not type its errors, so the reason is inferred from the error message (texts of the tfjs 4.11 WebGL backend). A browser or GPU crash that kills the tab never reaches the worker and cannot be caught.

## Logging

With `log: true` (in `setup`, or in `render.setup` for an implicit setup) every message received (`← received`) and sent (`→ sent`), including progress and error messages, is logged to the console with the prefix `[UpscalerOrchestrator]`. The setup message that turns logging on is logged too; `log: false` in a later setup turns it off.

Images are not logged: they are replaced by a short description. The messages actually exchanged are not modified.

| Image | Logged as |
|-------|-----------|
| `ImageBitmap` | `[ImageBitmap 1024×768]` |
| `ImageData` | `[ImageData 1024×768]` |
| `Blob` / `File` | `[Blob image/webp, 482113 bytes]` / `[File "photo.jpg" image/jpeg, 1843921 bytes]` |
| data URL | `[data URL image/png, 1.3 MB]` |
| plain URL | the URL itself |

```text
[UpscalerOrchestrator] ← received { action: 'render', requestId: 3, image: '[ImageBitmap 1024×768]', operations: [...] }
[UpscalerOrchestrator] → sent { action: 'render', requestId: 3, status: 'success', image: '[data URL image/png, 5.1 MB]', width: 2048, ... }
```

Worker logs appear in the browser console of the page (in Chrome and Firefox, in the worker's own context).

## Error codes

In the *Action* column, **all** means `setup`, `render` and `probe` (for `render` and `probe` also through their implicit setup); **—** means any message, before its action is known.

| Code | Action | Cause |
|------|--------|-------|
| `INVALID_MESSAGE` | — | The message is not an object |
| `MISSING_ACTION` | — | `action` missing or empty |
| `INVALID_ACTION` | — | `action` other than `setup`/`render`/`probe`/`cancel` (`details.allowed`) |
| `INVALID_PARAMS` | all, cancel | Missing or wrongly typed parameter, invalid URL, version or model name (`details.param`, plus `details.index` for `operations` and `preloadModels`) |
| `UNSUPPORTED_WORKER` | all | Worker created as a module |
| `IMPORT_FAILED` | all | No source could be loaded (`details.attempts`) |
| `UNSUPPORTED_ENV` | render | APIs missing in the worker (`OffscreenCanvas`, `createImageBitmap`, `ImageData`) |
| `IMAGE_DECODE_FAILED` | render | Image could not be downloaded or decoded |
| `MODEL_LOAD_FAILED` | render | Model script or weights not loaded (`details.model`, `details.stage`: `'script'` or `'weights'`, `details.attempts` for scripts). In `setup` it is reported in `preload.failed` and in `probe` in the `benchmarks` entry, not as an error |
| `RENDER_FAILED` | render | An operation failed (`details.step`, `details.model`, `details.completedSteps`, `details.skippedSteps`, `details.steps`), or all operations failed with `stopWhenFails: false` |
| `OUTPUT_ENCODE_FAILED` | render | Error while encoding the final image |
| `OUTPUT_TOO_LARGE` | render | The output would exceed the limit (`details.width`, `height`, `pixels`, `maxOutputPixels`, `source`); nothing was executed |
| `WORKER_UNUSABLE` | all | The GPU context was lost earlier: terminate the worker and create a new one (`details.recreateWorker: true`) |
| `CANCELLED` | render, probe | Stopped by `cancel` (`details.stage`; for a running render also `step`, `model`, `completedSteps`, `steps`; for a probe `benchmarked`) |
| `UNEXPECTED_ERROR` | — | Unclassified error |

Errors raised by the implicit setup of a `render` or `probe` (`INVALID_PARAMS`, `UNSUPPORTED_WORKER`, `IMPORT_FAILED`, …) carry `details.phase: 'setup'`.

Errors caused by an unrecoverable condition (`RENDER_FAILED`, `MODEL_LOAD_FAILED`, `OUTPUT_ENCODE_FAILED`) also carry `details.unrecoverable: true`, `details.reason` and `details.recreateWorker` (see [Failure handling](#failure-handling)).

A failed benchmark does not fail `probe`: the entry in `benchmarks` holds `error: { code, message }` (`BENCHMARK_FAILED`, or the code of the underlying failure).

### Load diagnosis (`details.attempts[]`)

| `reason` | Meaning |
|----------|---------|
| `network_or_cors` | No network, DNS, CORS or CSP block. The browser does not expose the exact cause to scripts: check the console. |
| `http_error` | The server answered with a non-2xx status (`httpStatus`, `statusText`) |
| `script_error` | File is downloadable but execution fails (wrong MIME type, syntax error; `contentType`) |
| `missing_global` | Script ran but did not define the expected global |

## Examples

### Promise helper for request/response

```js
const worker = new Worker('/js/upscalerOrchestrator.ww.js');
let nextId = 0;
const pending = new Map();

worker.onmessage = ({ data }) => {
  const p = pending.get(data.requestId);
  if (!p) return;
  if (data.status === 'progress') return p.onProgress?.(data);
  pending.delete(data.requestId);
  data.status === 'success' ? p.resolve(data) : p.reject(data.error);
};

function send(message, transfer = [], onProgress) {
  const requestId = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject, onProgress });
    worker.postMessage({ ...message, requestId }, transfer);
  });
}
```

### Render without setup

```js
const worker = new Worker('/js/upscalerOrchestrator.ww.js');
// ...helper as above...

const result = await send(
  {
    action: 'render',
    image: bitmap,
    operations: [{ model: 'ESRGANSlim2x' }],
    setup: { tfjsUrl: '/js/lib/tf.min.js', upscalerUrl: '/js/lib/upscaler.min.js' } // optional
  },
  [bitmap],
  (msg) => {
    if (msg.phase === 'setup') console.log('libraries loaded from', msg.sources);
  }
);
console.log(`setup ${result.setupMs} ms, total ${result.totalMs} ms`);
```

### Setup from CDN (default)

```js
const info = await send({ action: 'setup' });
console.log(info.sources, info.availableModels);
```

### Setup with local copies and CDN as backup

```js
await send({
  action: 'setup',
  tfjsUrl: '/js/lib/tf.min.js',
  upscalerUrl: ['/js/lib/upscaler.min.js', '/static/upscaler.min.js']
});
```

### Local-only setup, no CDN

```js
await send({
  action: 'setup',
  tfjsUrl: '/js/lib/tf.min.js',
  upscalerUrl: '/js/lib/upscaler.min.js',
  useCdnFallback: false
});
```

### Setup with specific versions

```js
await send({ action: 'setup', upscalerVersion: '1.0.0-beta.19', tfjsVersion: '4.11.0' });
```

### Setup with model preloading

```js
// at page load: libraries + the models the page will use, weights included
const info = await send({
  action: 'setup',
  preloadModels: ['MaximDeblurring', 'ESRGANSlim2x', { model: 'ESRGANThick4x', modelVersion: '1.0.0' }]
});
console.log('ready:', info.preload.loaded);
for (const { model, error } of info.preload.failed) {
  console.warn(`${model} not preloaded (${error.code}): it will be retried by the first render that uses it`);
}

// later, more models can be preloaded with another setup
await send({ action: 'setup', preloadModels: ['MaximDenoising'] });
```

### Setup with logging

```js
await send({ action: 'setup', log: true });   // from now on every message is logged
// ...
await send({ action: 'setup', log: false });  // logging off, nothing else changes
```

### Render: 2× upscaling and deblurring, result in an `<img>`


<b>NOTE:</b> Deblurring before upscaling is often faster and produces cleaner results. Upscaling a blurry image first causes the ESRGAN model to sharpen and hallucinate artifacts around the blur, which MAXIM then has to work harder to undo. Running MAXIM on the smaller original image also drastically reduces memory usage and inference time.


```js
const img = document.querySelector('#source');
const bitmap = await createImageBitmap(img);

const result = await send({
  action: 'render',
  image: bitmap,
  operations: [
    { model: 'MaximDeblurring', patchSize: 64, padding: 4 },
    { model: 'ESRGANSlim2x', patchSize: 64, padding: 4 }
  ]
}, [bitmap]); // bitmap transferred, not copied

document.querySelector('#result').src = result.image;
console.table(result.steps);
```

### Render from a user file, Blob output as WebP

```js
input.addEventListener('change', async () => {
  const file = input.files[0];
  const { image, width, height } = await send({
    action: 'render',
    image: file,
    operations: [{ model: 'ESRGANMedium4x' }],
    outputFormat: 'blob',
    outputType: 'image/webp',
    outputQuality: 0.9
  });
  const url = URL.createObjectURL(image);
  preview.src = url;
  preview.onload = () => URL.revokeObjectURL(url);
});
```

### Render with a progress bar

```js
const result = await send(
  { action: 'render', image: '/img/photo.jpg', operations: [{}, { model: 'MaximDenoising' }], reportProgress: true },
  [],
  ({ phase, step, totalSteps, progress }) => {
    if (phase === 'render') bar.value = (step + progress) / totalSteps;
  }
);
```

### Cancel a render

The helper above with an optional `AbortSignal`: aborting it sends `cancel` for that request, so a *Cancel* button and a timeout can share the same code.

```js
function send(message, transfer = [], onProgress, signal) {
  const requestId = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject, onProgress });
    worker.postMessage({ ...message, requestId }, transfer);
    // harmless if the request has already ended: 'cancel' then answers cancelled: []
    signal?.addEventListener(
      'abort',
      () => worker.postMessage({ action: 'cancel', target: requestId }),
      { once: true }
    );
  });
}

const controller = new AbortController();
cancelButton.onclick = () => controller.abort();
// cancelled by the button or after 2 minutes, whichever comes first
const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);

try {
  const bitmap = await createImageBitmap(file);
  const result = await send(
    { action: 'render', image: bitmap, operations: [{ model: 'ESRGANThick4x' }] },
    [bitmap],
    undefined,
    signal
  );
  output.src = result.image;
} catch (err) {
  if (err.code !== 'CANCELLED') throw err;
  console.info(`render cancelled (stage: ${err.details.stage})`);
}
```

To cancel everything not answered yet, for example when the user leaves the page section: `worker.postMessage({ action: 'cancel', all: true })`.

### Custom UMD model

```js
await send({
  action: 'render',
  image: bitmap,
  operations: [{
    model: { urls: '/js/models/my-model.min.js', global: 'MyModel' },
    patchSize: 128,
    padding: 8
  }]
}, [bitmap]);
```

### Probe the device

```js
const report = await send({ action: 'probe', benchmark: true, models: ['ESRGANSlim2x', 'MaximDeblurring'] });

console.log(report.capabilities.backend, report.recommendations.tier);
console.table(report.recommendations.models);       // patchSize / padding / estimatedTileMs per model
for (const { model, reason } of report.recommendations.discouraged) {
  console.warn(`${model}: ${reason}`);              // e.g. hide these options in the UI
}

// no need to store the report yourself: unless persistProbe is false, the worker saves it in
// IndexedDB and reuses it in the next session (see Report persistence)
console.log(report.source, report.persisted); // 'computed' | 'memory' | 'storage', true if saved
```

### Probe, then render with the recommended settings

Benchmark the candidate models first, then build the operations from the recommendations: deblurring, then the best usable ESRGAN model, each with the recommended `patchSize`/`padding`, skipping any model that is discouraged on this device or whose benchmark failed. ESRGAN candidates are ranked by quality first (thick, then medium, then slim) and, within the same quality, by scale factor (4× before 3×).

```js
const DEBLUR = 'MaximDeblurring';
// quality first, then the higher scale factor
const ESRGAN = [
  'ESRGANThick4x', 'ESRGANThick3x',
  'ESRGANMedium4x', 'ESRGANMedium3x',
  'ESRGANSlim4x', 'ESRGANSlim3x'
];

const report = await send({
  action: 'probe',
  benchmark: true,
  models: [DEBLUR, ...ESRGAN]
});
const { models: recommended, discouraged } = report.recommendations;

// usable: benchmarked successfully (it has a recommendation) and not discouraged
const usable = (model) =>
  model in recommended && !discouraged.some((d) => d.model === model);

const operation = (model) => ({
  model,
  patchSize: recommended[model].patchSize,
  padding: recommended[model].padding
});

const operations = [];
if (usable(DEBLUR)) operations.push(operation(DEBLUR));
const esrgan = ESRGAN.find(usable); // first usable in priority order
if (esrgan) operations.push(operation(esrgan));

// a new ImageBitmap per attempt: a transferred bitmap cannot be sent again
const render = async (ops) => {
  const bitmap = await createImageBitmap(file);
  return send({ action: 'render', image: bitmap, operations: ops }, [bitmap]);
};

if (operations.length === 0) {
  console.warn('No suitable model on this device:', discouraged);
} else {
  let result;
  try {
    result = await render(operations);
  } catch (err) {
    // a 4× output over maxOutputPixels: retry with the 3× variant of the same quality
    const fallback = esrgan?.replace(/4x$/, '3x');
    if (err.code !== 'OUTPUT_TOO_LARGE' || !fallback || fallback === esrgan || !usable(fallback)) {
      throw err;
    }
    console.warn(
      `${esrgan} would produce ${err.details.width}×${err.details.height}: retrying with ${fallback}`
    );
    operations[operations.length - 1] = operation(fallback);
    result = await render(operations); // may still fail with OUTPUT_TOO_LARGE: the image is too big
  }
  output.src = result.image;
  console.table(result.steps); // patchSize / padding actually used per operation
}
```

`OUTPUT_TOO_LARGE` is raised after loading the models and before any processing, so the retry costs only the check. The report is cached (and saved, see [Report persistence](#report-persistence)): running this again in a later session reuses the benchmarks without measuring the models again.

### Render with automatic configuration

```js
const result = await send({
  action: 'render',
  image: bitmap,
  autoConfig: true, // or set it once with setup
  operations: [
    { model: 'MaximDeblurring' },                 // patchSize and padding chosen by the worker
    { model: 'ESRGANSlim2x', patchSize: 128 }     // explicit patchSize kept, padding chosen
  ]
}, [bitmap]);

console.table(result.steps.map(({ model, patchSize, padding, auto }) => ({ model, patchSize, padding, auto })));
console.log(result.autoConfig, result.outputLimit);
```

### Output size limit

```js
await send({ action: 'setup', maxOutputPixels: 16_000_000 }); // 16 MP for every render

try {
  await send({ action: 'render', image: bitmap, operations: [{ model: 'ESRGANSlim4x' }] }, [bitmap]);
} catch (err) {
  if (err.code === 'OUTPUT_TOO_LARGE') {
    console.warn(`would be ${err.details.width}×${err.details.height}: try a 2× model or a smaller image`);
  }
}
```

### Continue when an operation fails

```js
const result = await send({
  action: 'render',
  image: bitmap,
  operations: [{ model: 'MaximDenoising' }, { model: 'MaximDeblurring' }, { model: 'ESRGANSlim2x' }],
  stopWhenFails: false // this render only; or set it once with setup
}, [bitmap]);

if (result.partial) {
  for (const step of result.steps.filter((s) => s.status === 'failed')) {
    console.warn(`operation ${step.index} (${step.model}) skipped: ${step.error.message}`);
  }
}
output.src = result.image; // result of the operations that succeeded
```

### Error handling

```js
try {
  await send({ action: 'render', image: bitmap, operations: [{ model: 'ESRGANThick8x' }] }, [bitmap]);
} catch (err) {
  if (err.details?.recreateWorker) {
    // GPU context lost (or WORKER_UNUSABLE): this worker cannot be used anymore
    worker.terminate();
    worker = new Worker('/js/upscalerOrchestrator.ww.js'); // re-attach onmessage
    return;
  }
  if (err.details?.unrecoverable) {
    // e.g. gpu_out_of_memory: retry with a smaller image or a lighter model
    console.warn(`unrecoverable error (${err.details.reason}):`, err.message);
    return;
  }
  switch (err.code) {
    case 'IMPORT_FAILED':     console.warn('library not loaded', err.details.attempts); break;
    case 'MODEL_LOAD_FAILED': console.warn(`model ${err.details.model} not loaded (${err.details.stage})`); break;
    case 'RENDER_FAILED':     console.error(`step ${err.details.step}`, err.message, err.details.skippedSteps); break;
    default:                  console.error(err.code, err.message);
  }
}
```

## Demo

The [demo page](https://gpizzimenti.github.io/UpScalerJS-Orchestrator/demo/) (source in [`demo/`](demo/)) is a test bench for the worker:

- it loads `upscalerOrchestrator.ww.js` **non-minified** from this repository, so it can be debugged in the browser console, while UpscalerJS, TensorFlow.js and the models are loaded from the CDNs;
- a toolbar selects the action and opens its panel, each with a preview of the exact message sent:
  - **`setup`**: versions, configuration, models to preload;
  - **`probe`**: `benchmark`, `refresh` and `targetTileMs`, models to benchmark, and optionally the options of the setup panel as `setup` for an implicit setup;
  - **`render`**: an *Original* area where an image is chosen by click or drag and drop, a *Rendered* area with the result (side by side on wide panels, stacked on narrow ones), an editor of the `operations` (model, `patchSize`, `padding`, `modelVersion`, reorder and remove), output parameters, per-render overrides of `stopWhenFails`, `autoConfig` and `maxOutputPixels`, and optionally the setup panel options as `setup`; while the render runs, a *Rendering…* overlay with a progress bar when `reportProgress` is on; the result shows its size, type, weight and time, with a download link; choosing a new image clears the previous result;
  - **`probe`** and **`render`** have a *Cancel* button, enabled while their request is pending, that sends `cancel` with its `requestId`;
- the *Messages* panel lists every message sent and received, with time, `requestId`, elapsed time and the JSON body (click a message to show or hide it), filters by kind, and new messages either at the bottom (*Auto-scroll*) or at the top (*Stack on top*);
- *Recreate worker* starts a fresh worker, needed to test different loading parameters (they apply only to the first setup) or after `WORKER_UNUSABLE`.

To run it locally, serve the repository root over HTTP (module scripts and workers do not run from `file://`), for example `npx serve .` or `python -m http.server`, then open `/demo/`.

## Notes

- **Memory**: the final size is the product of the scale factors in the chain (e.g. 1000 px with `ESRGANSlim4x` → 4000 px). 8× variants and chains of several upscalings can exhaust GPU memory: when TensorFlow.js reports it the render stops with `gpu_out_of_memory`, but a crash of the tab cannot be caught by the worker.
- **Auto configuration** relies on heuristics and on a short benchmark: it reduces the risk of slow tiles and oversized outputs, it does not guarantee that a render fits in GPU memory.
- **Continuing after a failure** (`stopWhenFails: false`) makes sense for errors of a single model; it never applies to unrecoverable errors, which always stop the render.
- **Render queue**: one render (or probe) at a time; a failed or cancelled render does not block the next ones.
- **`tf.nextFrame`** is replaced by the worker in its own TensorFlow.js instance (see [`cancel` — parameters](#cancel--parameters)); nothing else in the worker uses it.
- **MAXIM**: unquantized models, heavier and slower than ESRGAN; not yet verified with `upscaler@1.0.0-beta.19`.
- **`image` as a cross-origin URL**: the server must allow CORS, otherwise `IMAGE_DECODE_FAILED`.

## Credits & Acknowledgments

This project is built upon [UpscalerJS](https://upscalerjs.com/) ([official Github repo](https://github.com/thekevinscott/UpscalerJS)) and [TensorFlow.js](https://www.tensorflow.org/js) ([official Github repo](https://github.com/tensorflow/tfjs))...many thanks to [Kevin Scott](https://thekevinscott.com/super-resolution-with-js/), to all the [UpScaleJS contributors](https://github.com/thekevinscott/UpscalerJS/graphs/contributors) and to all [Tensor Flow People](https://github.com/orgs/tensorflow/people). 

Code and documentation built with the assistance of [Claude](https://claude.ai) (Anthropic, Claude Opus 5.5, via the Claude app and Claude Code).
