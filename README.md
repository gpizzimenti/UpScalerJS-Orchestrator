# UpscalerJS-Orchestrator


A Web Worker that runs [UpscalerJS](https://upscalerjs.com) off the main thread: it loads the library (and [TensorFlow.js](https://www.tensorflow.org/js)) from local paths or CDNs, applies a configurable **sequence of operations** to an image (upscaling, deblurring, denoising, …) and returns the result ready for `img.src`.

- Cascading fallback loading: given paths → jsDelivr → unpkg
- 25 models (all those at [upscalerjs.com/models](https://upscalerjs.com/models)), downloaded **only when used** and then cached
- Chained operations with no intermediate conversions (tensor → tensor)
- `render` can be sent right away: if needed, the setup runs transparently first
- Renders serialized in a queue, optional progress messages
- Structured errors with code and diagnosis (network/CORS, HTTP, script)

## Contents

- [Requirements](#requirements)
- [Protocol](#protocol)
- [Actions](#actions)
  - [`setup` — parameters](#setup--parameters)
  - [`render` — parameters](#render--parameters)
    - [`operation` object](#operation-object)
    - [Render without setup](#render-without-setup)
- [Models](#models)
- [Error codes](#error-codes)
  - [Load diagnosis (`details.attempts[]`)](#load-diagnosis-detailsattempts)
- [Examples](#examples)
  - [Promise helper for request/response](#promise-helper-for-requestresponse)
  - [Render without setup](#render-without-setup-1)
  - [Setup from CDN (default)](#setup-from-cdn-default)
  - [Setup with local copies and CDN as backup](#setup-with-local-copies-and-cdn-as-backup)
  - [Local-only setup, no CDN](#local-only-setup-no-cdn)
  - [Setup with specific versions](#setup-with-specific-versions)
  - [Render: 2× upscaling and deblurring, result in an `<img>`](#render-2-upscaling-and-deblurring-result-in-an-img)
  - [Render from a user file, Blob output as WebP](#render-from-a-user-file-blob-output-as-webp)
  - [Render with a progress bar](#render-with-a-progress-bar)
  - [Custom UMD model](#custom-umd-model)
  - [Error handling](#error-handling)
- [Notes](#notes)
- [Credits](#credits)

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
{ action: 'setup' | 'render', requestId?: any, ...params }
```

**Response**

```js
{ action, requestId, status: 'success' | 'error' | 'progress', ...payload }
// error:
{ action, requestId, status: 'error', error: { code, message, details? } }
```

`requestId` is optional and echoed back unchanged: use it to match responses to requests.

## Actions

| action   | Description | Prerequisites |
|----------|-------------|---------------|
| `setup`  | Loads TensorFlow.js and UpscalerJS. Idempotent: calls after a successful setup answer with `alreadyLoaded: true`. Optional: useful to preload the libraries (e.g. at page load) so the first render is faster. | — |
| `render` | Applies the `operations` to the image in order and returns the result. If the setup has not been done yet, it runs it first (see [Render without setup](#render-without-setup)). | — |

Any other `action` value returns `INVALID_ACTION`; a message without `action` returns `MISSING_ACTION`.

### `setup` — parameters

All optional.

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `upscalerUrl` | `string \| string[]` | — | Path(s) of `upscaler.min.js` (UMD build). Tried in order, before the CDNs. Relative paths are resolved against the worker URL. |
| `tfjsUrl` | `string \| string[]` | — | Path(s) of `tf.min.js`. Ignored if `tf` is already present in the worker. |
| `useCdnFallback` | `boolean` | `true` | After the given paths, try jsDelivr and unpkg. With `false` only the given paths are used. |
| `upscalerVersion` | `string` | `'1.0.0-beta.19'` | npm version, range or tag for the UpscalerJS CDN URLs (e.g. `'1.0.0-beta.19'`, `'^1.0.0-beta.19'`, `'latest'`). |
| `tfjsVersion` | `string` | `'4.11.0'` | npm version, range or tag for the TensorFlow.js CDN URLs. |

Versions apply **only** to CDN URLs, not to local paths. The defaults are aligned: `upscaler@1.0.0-beta.19` declares the peerDependency `@tensorflow/tfjs ~4.11.0`.

**Success response**

| Field | Description |
|-------|-------------|
| `alreadyLoaded` | `true` if setup had already completed |
| `sources` | `{ tfjs, upscaler }`: URLs actually loaded (`tfjs: 'preloaded'` if already present) |
| `requestedVersions` | `{ upscaler, tfjs }` used for the CDNs (`null` with `useCdnFallback: false`) |
| `tfVersion` | loaded TensorFlow.js version |
| `availableModels` | model names usable in `render` |
| `loadedModels` | models already cached (only with `alreadyLoaded: true`) |
| `failedAttempts` | sources that failed before the successful one (shows whether the fallback kicked in) |

### `render` — parameters

| Parameter | Type | Required | Default | Values / notes |
|-----------|------|:---:|---------|----------------|
| `image` | `ImageBitmap \| ImageData \| Blob \| File \| string` | ✔ | — | `ImageBitmap` recommended (transferred without copying). `string` = URL or data URL, downloaded with `fetch` (cross-origin requires CORS; relative URLs are resolved against the **worker** URL, not the page). |
| `operations` | `object[]` | ✔ | — | Non-empty array, executed in the given order. See the next table. |
| `outputFormat` | `string` | | `'dataURL'` | `'dataURL'` (assignable to `img.src`) \| `'blob'` |
| `outputType` | `string` | | `'image/png'` | Any `image/*` MIME type supported by `OffscreenCanvas.convertToBlob` (`image/png`, `image/jpeg`, `image/webp`) |
| `outputQuality` | `number` | | — | `0`…`1`, only for `image/jpeg` and `image/webp` |
| `reportProgress` | `boolean` | | `false` | Sends intermediate messages with `status: 'progress'` and `phase: 'render'` (only for operations with `patchSize`) |
| `setup` | `object` | | `{}` | Same parameters as the [`setup` action](#setup--parameters). Used only if the setup has not been done yet, ignored otherwise. Validated before any download. |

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
| `steps` | `[{ index, model, inputSize: {width,height}, outputSize: {width,height}, ms }]` |
| `setupMs` | duration of the implicit setup; `0` if the setup was already done |
| `totalMs` | total duration, including setup, decoding and encoding |

**Progress messages**

Every `progress` message has a `phase` property:

```js
// phase 'setup': only when this render triggered the setup; always sent, once, before the render starts
{ action: 'render', requestId, status: 'progress', phase: 'setup',
  alreadyLoaded: false, sources, requestedVersions, availableModels, tfVersion, failedAttempts, setupMs }

// phase 'render': only with reportProgress: true
{ action: 'render', requestId, status: 'progress', phase: 'render', step, totalSteps, model, progress /* 0..1 */ }
```

#### Render without setup

A `render` can be the first message sent to the worker:

1. the render parameters are validated (an invalid request fails with `INVALID_PARAMS` without downloading anything);
2. the setup runs with the parameters in `setup` (or the defaults);
3. on success a `progress` message with `phase: 'setup'` is sent, with the same content as the `setup` action response, then the render continues;
4. on failure the render ends with a final `error` message carrying the setup error code (e.g. `IMPORT_FAILED`) and `details.phase: 'setup'`; a later request retries the setup from scratch.

Concurrent renders sent before the setup completes share a single setup: the libraries are downloaded once, and each render receives its own `phase: 'setup'` message.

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

A model's script is downloaded the first time an operation requests it and stays cached for later renders. The first render with a new model is therefore slower.

## Error codes

| Code | Action | Cause |
|------|--------|-------|
| `INVALID_MESSAGE` | — | The message is not an object |
| `MISSING_ACTION` | — | `action` missing or empty |
| `INVALID_ACTION` | — | `action` other than `setup`/`render` (`details.allowed`) |
| `INVALID_PARAMS` | both | Missing or wrongly typed parameter, invalid URL or version (`details.index` for operations) |
| `UNSUPPORTED_WORKER` | both | Worker created as a module |
| `IMPORT_FAILED` | both | No source could be loaded (`details.attempts`) |
| `UNSUPPORTED_ENV` | render | APIs missing in the worker (`OffscreenCanvas`, `createImageBitmap`, `ImageData`) |
| `IMAGE_DECODE_FAILED` | render | Image could not be downloaded or decoded |
| `MODEL_LOAD_FAILED` | render | Model UMD script not loaded (`details.model`, `details.attempts`) |
| `RENDER_FAILED` | render | Error during an operation (`details.step`, `details.model`) |
| `OUTPUT_ENCODE_FAILED` | render | Error while encoding the final image |
| `UNEXPECTED_ERROR` | — | Unclassified error |

Errors raised by the implicit setup of a `render` (`INVALID_PARAMS`, `UNSUPPORTED_WORKER`, `IMPORT_FAILED`, …) carry `details.phase: 'setup'`.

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

### Error handling

```js
try {
  await send({ action: 'render', image: bitmap, operations: [{ model: 'ESRGANThick8x' }] }, [bitmap]);
} catch (err) {
  switch (err.code) {
    case 'IMPORT_FAILED':     console.warn('library not loaded', err.details.attempts); break;
    case 'MODEL_LOAD_FAILED': console.warn(err.details.attempts); break;
    case 'RENDER_FAILED':     console.error(`step ${err.details.step}`, err.message); break;
    default:                  console.error(err.code, err.message);
  }
}
```

## Notes

- **Memory**: the final size is the product of the scale factors in the chain (e.g. 1000 px with `ESRGANSlim4x` → 4000 px). 8× variants and chains of several upscalings can exhaust GPU memory and crash the tab without the worker being able to catch the error.
- **Render queue**: one render at a time; a failed render does not block the next ones.
- **MAXIM**: unquantized models, heavier and slower than ESRGAN; not yet verified with `upscaler@1.0.0-beta.19`.
- **`image` as a cross-origin URL**: the server must allow CORS, otherwise `IMAGE_DECODE_FAILED`.

## Credits

Code and documentation built with the assistance of [Claude](https://claude.ai) (Anthropic).
