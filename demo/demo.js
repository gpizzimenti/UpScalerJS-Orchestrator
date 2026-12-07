/**
 * UpscalerJS-Orchestrator demo page.
 * Loads the non-minified worker from the repository and drives it through a form.
 *
 * Built with the assistance of Claude (Anthropic, Claude Opus 5.5, via the Claude app
 * and Claude Code) — https://claude.ai
 */

const WORKER_URL = new URL("../upscalerOrchestrator.ww.js", import.meta.url);

/** Model names of the worker registry, grouped for the form (checked against availableModels). */
const MODEL_GROUPS = [
	[
		"ESRGAN Slim",
		["ESRGANSlim2x", "ESRGANSlim3x", "ESRGANSlim4x", "ESRGANSlim8x"],
	],
	[
		"ESRGAN Medium",
		["ESRGANMedium2x", "ESRGANMedium3x", "ESRGANMedium4x", "ESRGANMedium8x"],
	],
	[
		"ESRGAN Thick",
		["ESRGANThick2x", "ESRGANThick3x", "ESRGANThick4x", "ESRGANThick8x"],
	],
	[
		"ESRGAN Legacy",
		[
			"ESRGANLegacyDiv2kX2",
			"ESRGANLegacyDiv2kX3",
			"ESRGANLegacyDiv2kX4",
			"ESRGANLegacyPSNRSmall",
			"ESRGANLegacyGANS",
		],
	],
	["Default", ["DefaultUpscalerJSModel"]],
	[
		"MAXIM (restoration)",
		[
			"MaximDeblurring",
			"MaximDehazingIndoor",
			"MaximDehazingOutdoor",
			"MaximDenoising",
			"MaximDeraining",
			"MaximEnhancement",
			"MaximRetouching",
		],
	],
];

const $ = (selector) => document.querySelector(selector);

const ui = {
	workerState: $("#worker-state"),
	recreate: $("#recreate-worker"),
	actionRadios: document.querySelectorAll('input[name="action"]'),
	panels: document.querySelectorAll(".panel"),
	setupForm: $("#panel-setup"),
	setupPreview: $("#setup-preview"),
	runSetup: $("#run-setup"),
	modelsGroups: $("#models-groups"),
	modelsCount: $("#models-count"),
	modelsClear: $("#models-clear"),
	probeForm: $("#panel-probe"),
	probePreview: $("#probe-preview"),
	runProbe: $("#run-probe"),
	cancelProbe: $("#cancel-probe"),
	renderForm: $("#panel-render"),
	renderPreview: $("#render-preview"),
	runRender: $("#run-render"),
	cancelRender: $("#cancel-render"),
	operationsList: $("#operations-list"),
	addOperation: $("#add-operation"),
	operationTemplate: $("#operation-template"),
	dropZone: $("#drop-zone"),
	fileInput: $("#render-file"),
	dropHint: $("#drop-hint"),
	originalImg: $("#original-img"),
	originalCaption: $("#original-caption"),
	renderedFrame: $("#rendered-frame"),
	renderedImg: $("#rendered-img"),
	renderedOpen: $("#rendered-open"),
	imageDialog: $("#image-dialog"),
	imageDialogImg: $("#image-dialog-img"),
	imageDialogSize: $("#image-dialog-size"),
	imageDialogHeader: $(".image-dialog-header"),
	imageZoom: $("#image-zoom"),
	renderedEmpty: $("#rendered-empty"),
	renderedCaption: $("#rendered-caption"),
	rendering: $("#rendering"),
	renderProgress: $("#render-progress"),
	probeModels: $("#probe-models"),
	probeModelsGroups: $("#probe-models-groups"),
	probeModelsCount: $("#probe-models-count"),
	probeModelsClear: $("#probe-models-clear"),
	log: $("#log"),
	status: $("#status"),
	clearLog: $("#clear-log"),
	filters: document.querySelectorAll(".filters input[value]"),
	orderRadios: document.querySelectorAll('input[name="log-order"]'),
	entryTemplate: $("#log-entry-template"),
};

const app = {
	worker: null,
	unusable: false,
	nextId: 0,
	/** requestId -> { action, sentAt, cancelling? } for requests without a final answer yet */
	pending: new Map(),
	/** Sequence number of the next log entry (drives the CSS order in "stack" mode) */
	nextEntry: 0,
};

// ─── Worker ──────────────────────────────────────────────────────────────────

function updateWorkerState() {
	let state = "idle";
	let text = "idle";
	if (!app.worker) {
		state = "none";
		text = "not created";
	} else if (app.unusable) {
		state = "unusable";
		text = "unusable — recreate it";
	} else if (app.pending.size > 0) {
		state = "busy";
		text = `busy (${app.pending.size} pending)`;
	}
	ui.workerState.dataset.state = state;
	ui.workerState.textContent = text;
	updateRunButtons();
}

/** One request at a time from the page; render also needs an image. */
function updateRunButtons() {
	const busy = app.pending.size > 0;
	ui.runSetup.disabled = busy;
	ui.runProbe.disabled = busy;
	ui.runRender.disabled = busy || !render.file;
	ui.cancelProbe.disabled = cancellableId("probe") === null;
	ui.cancelRender.disabled = cancellableId("render") === null;
}

/** requestId of the pending request of this action not cancelled yet, or null. */
function cancellableId(action) {
	for (const [requestId, info] of app.pending) {
		if (info.action === action && !info.cancelling) return requestId;
	}
	return null;
}

/** Sends action 'cancel' for the pending request of this action. */
function cancelRequest(action) {
	const target = cancellableId(action);
	if (target === null) return;
	app.pending.get(target).cancelling = true;
	send({ action: "cancel", target });
	setStatus(`Cancelling #${target} ${action}…`);
}

function createWorker() {
	app.worker = new Worker(WORKER_URL);
	app.unusable = false;
	app.worker.addEventListener("message", (event) =>
		onWorkerMessage(event.data),
	);
	app.worker.addEventListener("error", (event) => {
		// e.g. the worker script could not be loaded or threw at the top level
		addLocalEntry("error", "Worker error", {
			message: event.message || "error event without message",
			filename: event.filename,
			lineno: event.lineno,
		});
	});
	updateWorkerState();
}

function recreateWorker() {
	app.worker?.terminate();
	for (const [requestId, { action }] of app.pending) {
		addLocalEntry("error", `#${requestId} ${action} aborted`, {
			reason: "worker terminated before answering",
		});
	}
	app.pending.clear();
	if (render.activeId !== null) {
		resetRendered();
		ui.renderedCaption.textContent = "Render aborted: worker recreated.";
	}
	createWorker();
	addLocalEntry("sent", "Worker recreated", { url: WORKER_URL.href });
	setStatus("Worker recreated: the next setup loads the libraries again.");
}

function send(message) {
	if (!app.worker) createWorker();
	const requestId = ++app.nextId;
	const full = { ...message, requestId };
	app.pending.set(requestId, {
		action: message.action,
		sentAt: performance.now(),
	});
	addEntry("sent", full);
	app.worker.postMessage(full);
	updateWorkerState();
	return requestId;
}

function onWorkerMessage(data) {
	const info = app.pending.get(data?.requestId);
	const elapsed = info ? Math.round(performance.now() - info.sentAt) : null;

	addEntry(data?.status || "received", data, elapsed);
	onRenderMessage(data);

	// implicit setup of a render/probe: same check as an explicit setup
	if (data?.phase === "setup") checkModelList(data.availableModels);
	if (data?.status === "progress") return;
	if (info) app.pending.delete(data.requestId);

	if (data?.status === "error") {
		if (data.error?.details?.recreateWorker) app.unusable = true;
		setStatus(
			`#${data.requestId} ${data.action}: error ${data.error?.code} — ${data.error?.message}`,
		);
	} else if (data?.status === "success") {
		setStatus(
			`#${data.requestId} ${data.action}: success${elapsed === null ? "" : ` in ${elapsed} ms`}`,
		);
		if (data.action === "setup") checkModelList(data.availableModels);
	}
	updateWorkerState();
}

/** Warns when the page model list and the worker registry differ. */
function checkModelList(available) {
	if (!Array.isArray(available)) return;
	const local = new Set(MODEL_GROUPS.flatMap(([, names]) => names));
	const remote = new Set(available);
	const missingHere = [...remote].filter((name) => !local.has(name));
	const missingThere = [...local].filter((name) => !remote.has(name));
	if (missingHere.length === 0 && missingThere.length === 0) return;
	addLocalEntry("error", "Model list out of sync", {
		inWorkerOnly: missingHere,
		inPageOnly: missingThere,
		hint: "update MODEL_GROUPS in demo.js",
	});
}

// ─── Output log ──────────────────────────────────────────────────────────────

function setStatus(text) {
	ui.status.textContent = text;
}

/** JSON for display: long data URLs and binary objects are summarized. */
function toDisplayJson(value) {
	return JSON.stringify(
		value,
		(_key, v) => {
			if (typeof v === "string" && v.startsWith("data:") && v.length > 200) {
				return `${v.slice(0, 60)}… (${v.length} chars)`;
			}
			if (typeof File !== "undefined" && v instanceof File) {
				return `[File "${v.name}" ${v.type || "unknown type"}, ${v.size} bytes]`;
			}
			if (typeof Blob !== "undefined" && v instanceof Blob) {
				return `[Blob ${v.type || "unknown type"}, ${v.size} bytes]`;
			}
			if (typeof ImageBitmap !== "undefined" && v instanceof ImageBitmap) {
				return `[ImageBitmap ${v.width}×${v.height}]`;
			}
			return v;
		},
		2,
	);
}

function timeLabel() {
	return new Date().toLocaleTimeString([], { hour12: false });
}

/** Where new entries appear: "autoscroll" (bottom) or "stack" (top). */
function logOrder() {
	return document.querySelector('input[name="log-order"]:checked').value;
}

/** Keeps the newest entry in view: bottom in "autoscroll", top in "stack". */
function revealNewest() {
	if (logOrder() === "stack") ui.log.scrollTop = 0;
	else ui.log.scrollTop = ui.log.scrollHeight;
}

function applyOrder() {
	ui.log.dataset.order = logOrder();
	revealNewest();
}

function appendEntry(status, label, meta, json) {
	const entry = ui.entryTemplate.content.firstElementChild.cloneNode(true);
	entry.dataset.status = status;
	entry.querySelector(".badge").textContent = label;
	entry.querySelector(".meta").textContent = meta;
	entry.querySelector("code").textContent = json;
	// DOM order stays chronological; "stack" mode reverses it visually with CSS order
	entry.style.setProperty("--seq", String(app.nextEntry++));
	entry.querySelector("summary").title =
		status === "sent"
			? "Show or hide the body of the sent message"
			: "Show or hide the body of the received message";
	if (status === "error") entry.querySelector("details").open = true;
	entry.querySelector(".copy").addEventListener("click", (event) => {
		copyText(json, event.currentTarget);
	});
	ui.log.append(entry);
	revealNewest();
}

/** Entry for a message sent to or received from the worker. */
function addEntry(status, data, elapsed = null) {
	const parts = [timeLabel()];
	if (data?.requestId !== undefined) parts.push(`#${data.requestId}`);
	if (data?.action) parts.push(data.action);
	if (data?.phase) parts.push(`phase ${data.phase}`);
	if (data?.status === "error" && data.error?.code) parts.push(data.error.code);
	if (elapsed !== null) parts.push(`+${elapsed} ms`);
	const label = status === "sent" ? "→ sent" : `← ${status}`;
	appendEntry(status, label, parts.join(" · "), toDisplayJson(data));
}

/** Entry generated by the page itself (worker errors, notices). */
function addLocalEntry(status, title, details) {
	appendEntry(
		status,
		status === "sent" ? "page" : status,
		`${timeLabel()} · ${title}`,
		toDisplayJson(details),
	);
}

function applyFilters() {
	const hidden = [...ui.filters]
		.filter((input) => !input.checked)
		.map((input) => input.value);
	if (hidden.length > 0) ui.log.dataset.hide = hidden.join(" ");
	else delete ui.log.dataset.hide;
}

async function copyText(text, button) {
	const original = button.textContent;
	try {
		await navigator.clipboard.writeText(text);
		button.textContent = "Copied";
	} catch (_) {
		button.textContent = "Copy failed";
	}
	setTimeout(() => {
		button.textContent = original;
	}, 1500);
}

// ─── Model pickers (setup.preloadModels, probe.models) ──────────────────────

/** Checkbox groups of all models, named `inputName`; calls onChange on group toggles. */
function renderModelGroups(container, inputName, idPrefix, onChange) {
	for (const [title, names] of MODEL_GROUPS) {
		const group = document.createElement("fieldset");
		const legend = document.createElement("legend");
		legend.textContent = title;
		const toggle = document.createElement("button");
		toggle.type = "button";
		toggle.className = "group-toggle";
		toggle.textContent = "Select all";
		toggle.addEventListener("click", () => {
			const boxes = group.querySelectorAll('input[type="checkbox"]');
			const selectAll = [...boxes].some((box) => !box.checked);
			for (const box of boxes) box.checked = selectAll;
			onChange();
		});
		group.append(legend, toggle);
		for (const name of names) {
			const row = document.createElement("div");
			row.className = "check";
			const input = document.createElement("input");
			input.type = "checkbox";
			input.id = `${idPrefix}-${name}`;
			input.name = inputName;
			input.value = name;
			const label = document.createElement("label");
			label.htmlFor = input.id;
			label.textContent = name;
			row.append(input, label);
			group.append(row);
		}
		container.append(group);
	}
}

function selectedModels(container) {
	return [...container.querySelectorAll('input[type="checkbox"]:checked')].map(
		(input) => input.value,
	);
}

/** Updates the counter and the "Select all / Deselect all" labels of a picker. */
function updateModelPicker(container, countOutput) {
	countOutput.textContent = `${selectedModels(container).length} selected`;
	for (const group of container.querySelectorAll("fieldset")) {
		const boxes = [...group.querySelectorAll('input[type="checkbox"]')];
		group.querySelector(".group-toggle").textContent = boxes.every(
			(box) => box.checked,
		)
			? "Deselect all"
			: "Select all";
	}
}

function clearModelPicker(container, onChange) {
	for (const box of container.querySelectorAll('input[type="checkbox"]')) {
		box.checked = false;
	}
	onChange();
}

// ─── Setup panel ─────────────────────────────────────────────────────────────

/** Builds the setup message from the form: empty fields are not sent. */
function buildSetupMessage() {
	const form = ui.setupForm.elements;
	const message = { action: "setup", useCdnFallback: true };

	for (const name of ["upscalerVersion", "tfjsVersion"]) {
		const value = form[name].value.trim();
		if (value) message[name] = value;
	}
	for (const name of ["log", "stopWhenFails", "autoConfig", "persistProbe"]) {
		message[name] = form[name].checked;
	}
	for (const name of ["maxOutputPixels", "targetTileMs"]) {
		const input = form[name];
		if (input.value !== "" && !Number.isNaN(input.valueAsNumber)) {
			message[name] = input.valueAsNumber;
		}
	}
	const models = selectedModels(ui.modelsGroups);
	if (models.length > 0) message.preloadModels = models;
	return message;
}

function onSetupChange() {
	ui.setupPreview.textContent = toDisplayJson(buildSetupMessage());
	updateModelPicker(ui.modelsGroups, ui.modelsCount);
	onProbeChange(); // the probe and render messages may embed the setup options
	onRenderChange();
}

function onSetupSubmit(event) {
	event.preventDefault();
	if (!ui.setupForm.checkValidity()) {
		ui.setupForm.reportValidity(); // shows the message and focuses the first invalid field
		return;
	}
	send(buildSetupMessage());
}

// ─── Probe panel ─────────────────────────────────────────────────────────────

/** Builds the probe message; models only with benchmark, setup only if requested. */
function buildProbeMessage() {
	const form = ui.probeForm.elements;
	const message = {
		action: "probe",
		benchmark: form.benchmark.checked,
		refresh: form.refresh.checked,
	};
	const target = form.targetTileMs;
	if (target.value !== "" && !Number.isNaN(target.valueAsNumber)) {
		message.targetTileMs = target.valueAsNumber;
	}
	if (message.benchmark) {
		const models = selectedModels(ui.probeModelsGroups);
		if (models.length > 0) message.models = models;
	}
	if (form.includeSetup.checked) {
		const { action: _action, ...setup } = buildSetupMessage();
		message.setup = setup;
	}
	return message;
}

function onProbeChange() {
	ui.probeModels.disabled = !ui.probeForm.elements.benchmark.checked;
	ui.probePreview.textContent = toDisplayJson(buildProbeMessage());
	updateModelPicker(ui.probeModelsGroups, ui.probeModelsCount);
}

function onProbeSubmit(event) {
	event.preventDefault();
	if (!ui.probeForm.checkValidity()) {
		ui.probeForm.reportValidity();
		return;
	}
	if (
		ui.probeForm.elements.includeSetup.checked &&
		!ui.setupForm.checkValidity()
	) {
		// the embedded setup options are invalid: show them in their panel
		document.querySelector("#action-setup").checked = true;
		showPanel("setup");
		ui.setupForm.reportValidity();
		setStatus("Fix the setup options before sending them with the probe.");
		return;
	}
	send(buildProbeMessage());
}

// ─── Render panel ────────────────────────────────────────────────────────────

const render = {
	/** Image chosen in "Original" (sent as is: copying a File to the worker is cheap) */
	file: null,
	/** Object URLs to release when replaced */
	originalUrl: null,
	renderedUrl: null,
	/** requestId whose result goes to "Rendered"; results of other requests are ignored */
	activeId: null,
	/** Unique ids for the operation rows */
	nextOperation: 0,
};

function formatBytes(n) {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function fillModelSelect(select, selected) {
	for (const [title, names] of MODEL_GROUPS) {
		const group = document.createElement("optgroup");
		group.label = title;
		for (const name of names) {
			const option = new Option(name, name, false, name === selected);
			group.append(option);
		}
		select.append(group);
	}
}

/** Adds an operation row; labels get unique ids, buttons a positional name. */
function addOperation(model = "ESRGANSlim2x") {
	const row = ui.operationTemplate.content.firstElementChild.cloneNode(true);
	const n = render.nextOperation++;
	for (const control of row.querySelectorAll("[data-name]")) {
		control.id = `op-${n}-${control.dataset.name}`;
		control.name = `op-${n}-${control.dataset.name}`;
		row.querySelector(`label[data-for="${control.dataset.name}"]`).htmlFor =
			control.id;
	}
	fillModelSelect(row.querySelector('[data-name="model"]'), model);
	ui.operationsList.append(row);
	refreshOperations();
}

/** Renumbers the rows and updates the move/remove buttons. */
function refreshOperations() {
	const rows = [...ui.operationsList.children];
	rows.forEach((row, i) => {
		row.querySelector(".op-index").textContent = `${i + 1}.`;
		const up = row.querySelector('[data-op="up"]');
		const down = row.querySelector('[data-op="down"]');
		const remove = row.querySelector('[data-op="remove"]');
		up.disabled = i === 0;
		down.disabled = i === rows.length - 1;
		remove.disabled = rows.length === 1; // a render needs at least one operation
		up.ariaLabel = `Move operation ${i + 1} up`;
		down.ariaLabel = `Move operation ${i + 1} down`;
		remove.ariaLabel = `Remove operation ${i + 1}`;
	});
	onRenderChange();
}

function onOperationClick(event) {
	const button = event.target.closest("button[data-op]");
	if (!button) return;
	const row = button.closest(".operation");
	const op = button.dataset.op;
	if (op === "up" && row.previousElementSibling) {
		row.previousElementSibling.before(row);
	} else if (op === "down" && row.nextElementSibling) {
		row.nextElementSibling.after(row);
	} else if (op === "remove") {
		const next = row.nextElementSibling || row.previousElementSibling;
		row.remove();
		// keep the focus in the list instead of losing it with the removed button
		next?.querySelector('[data-op="remove"]')?.focus();
	}
	refreshOperations();
	if (op !== "remove") button.focus();
}

function readOperations() {
	return [...ui.operationsList.children].map((row) => {
		const value = (name) => row.querySelector(`[data-name="${name}"]`);
		const operation = { model: value("model").value };
		for (const name of ["patchSize", "padding"]) {
			const input = value(name);
			if (input.value !== "" && !Number.isNaN(input.valueAsNumber)) {
				operation[name] = input.valueAsNumber;
			}
		}
		const version = value("modelVersion").value.trim();
		if (version) operation.modelVersion = version;
		return operation;
	});
}

/** Builds the render message: empty fields and "setup value" overrides are not sent. */
function buildRenderMessage() {
	const form = ui.renderForm.elements;
	const message = {
		action: "render",
		image: render.file,
		operations: readOperations(),
		outputFormat: form.outputFormat.value,
		outputType: form.outputType.value,
		reportProgress: form.reportProgress.checked,
	};
	const quality = form.outputQuality;
	if (
		!quality.disabled &&
		quality.value !== "" &&
		!Number.isNaN(quality.valueAsNumber)
	) {
		message.outputQuality = quality.valueAsNumber;
	}
	for (const name of ["stopWhenFails", "autoConfig"]) {
		if (form[name].value !== "") message[name] = form[name].value === "true";
	}
	if (form.limitMode.value === "none") message.maxOutputPixels = null;
	if (form.limitMode.value === "limit") {
		const limit = form.maxOutputPixels;
		if (limit.value !== "" && !Number.isNaN(limit.valueAsNumber)) {
			message.maxOutputPixels = limit.valueAsNumber;
		}
	}
	if (form.includeSetup.checked) {
		const { action: _action, ...setup } = buildSetupMessage();
		message.setup = setup;
	}
	return message;
}

function onRenderChange() {
	const form = ui.renderForm.elements;
	form.outputQuality.disabled = form.outputType.value === "image/png";
	const limited = form.limitMode.value === "limit";
	form.maxOutputPixels.disabled = !limited;
	form.maxOutputPixels.required = limited;
	ui.renderPreview.textContent = toDisplayJson(buildRenderMessage());
	updateRunButtons();
}

// ── Original ──

function chooseFile(file) {
	if (!file) return;
	if (!file.type.startsWith("image/")) {
		setStatus(`"${file.name}" is not an image.`);
		return;
	}
	render.file = file;
	if (render.originalUrl) URL.revokeObjectURL(render.originalUrl);
	render.originalUrl = URL.createObjectURL(file);
	ui.originalImg.alt = `Original: ${file.name}`;
	ui.originalImg.src = render.originalUrl;
	ui.originalImg.hidden = false;
	ui.dropHint.hidden = true;
	ui.originalCaption.textContent = `${file.name} · ${file.type} · ${formatBytes(file.size)}`;
	ui.originalImg.decode().then(
		() => {
			ui.originalCaption.textContent = `${file.name} · ${ui.originalImg.naturalWidth}×${ui.originalImg.naturalHeight} · ${file.type} · ${formatBytes(file.size)}`;
		},
		() => setStatus(`"${file.name}" cannot be decoded by the browser.`),
	);
	resetRendered();
	onRenderChange();
}

// ── Rendered ──

/** Space the dialog can give to the image: the page minus margins, borders and header. */
function imageDialogRoom() {
	const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
	return {
		width: innerWidth - 2 * rem - 2,
		height: innerHeight - 2 * rem - 2 - ui.imageDialogHeader.offsetHeight,
	};
}

/**
 * Shows the dialog image at actual size or fitted (contain) in the dialog.
 * The toggle is offered only when the actual size does not fit.
 */
function setImageZoom(fit) {
	const img = ui.imageDialogImg;
	// sizes of the already decoded Rendered image: the dialog copy may still be decoding
	const { naturalWidth: width, naturalHeight: height } = ui.renderedImg;
	const room = imageDialogRoom();
	const larger = width > room.width || height > room.height;
	const fitted = fit && larger;
	const scale = fitted ? Math.min(room.width / width, room.height / height) : 1;
	img.width = Math.max(1, Math.floor(width * scale));
	img.height = Math.max(1, Math.floor(height * scale));
	ui.imageZoom.disabled = !larger;
	ui.imageZoom.dataset.zoom = fitted ? "fit" : "actual";
	const hint = fitted
		? "Click to show the image at actual size"
		: "Click to fit the image in the window";
	if (larger) {
		ui.imageZoom.title = hint;
		ui.imageZoom.ariaLabel = hint;
	} else {
		ui.imageZoom.removeAttribute("title");
		ui.imageZoom.removeAttribute("aria-label");
	}
	ui.imageDialogSize.textContent = fitted
		? `${width}×${height} · fitted ${Math.round(scale * 100)}%`
		: `${width}×${height}`;
}

/** Modal with the rendered image at its actual size (scrollable when larger than the page). */
function openImageDialog() {
	if (ui.renderedOpen.hidden || !ui.renderedImg.src) return;
	ui.imageDialogImg.src = ui.renderedImg.src;
	ui.imageDialogImg.alt = ui.renderedImg.alt;
	ui.imageDialog.showModal(); // first, so the header height is measurable
	setImageZoom(false);
}

function initImageDialog() {
	ui.renderedOpen.addEventListener("click", openImageDialog);
	ui.imageZoom.addEventListener("click", () =>
		setImageZoom(ui.imageZoom.dataset.zoom !== "fit"),
	);
	// keep the fitted size right when the window changes
	addEventListener("resize", () => {
		if (ui.imageDialog.open) setImageZoom(ui.imageZoom.dataset.zoom === "fit");
	});
	// Light dismiss for browsers without <dialog closedby>
	if (!("closedBy" in HTMLDialogElement.prototype)) {
		ui.imageDialog.addEventListener("click", (event) => {
			if (event.target !== ui.imageDialog) return;
			const rect = ui.imageDialog.getBoundingClientRect();
			const inside =
				rect.top <= event.clientY &&
				event.clientY <= rect.bottom &&
				rect.left <= event.clientX &&
				event.clientX <= rect.right;
			if (!inside) ui.imageDialog.close();
		});
	}
}

function setRendering(active, withProgress = false) {
	ui.rendering.hidden = !active;
	ui.renderedFrame.ariaBusy = String(active);
	ui.renderProgress.hidden = !withProgress;
	ui.renderProgress.removeAttribute("value"); // indeterminate until the first progress
	// the placeholder text would show through the overlay
	ui.renderedEmpty.hidden = active || !ui.renderedOpen.hidden;
}

/** Clears "Rendered"; a render still running is no longer shown when it ends. */
function resetRendered() {
	render.activeId = null;
	setRendering(false);
	if (render.renderedUrl) URL.revokeObjectURL(render.renderedUrl);
	render.renderedUrl = null;
	ui.renderedOpen.hidden = true;
	ui.renderedImg.removeAttribute("src");
	ui.imageDialogImg.removeAttribute("src");
	ui.renderedEmpty.hidden = false;
	ui.renderedCaption.replaceChildren();
}

function showRenderResult(data) {
	setRendering(false);
	if (render.renderedUrl) URL.revokeObjectURL(render.renderedUrl);
	render.renderedUrl = null;
	let src = data.image;
	if (typeof Blob !== "undefined" && data.image instanceof Blob) {
		render.renderedUrl = URL.createObjectURL(data.image);
		src = render.renderedUrl;
	}
	ui.renderedImg.src = src;
	ui.renderedImg.alt = `Rendered image, ${data.width}×${data.height}`;
	ui.renderedOpen.hidden = false;
	ui.renderedEmpty.hidden = true;

	const parts = [
		`${data.width}×${data.height}`,
		data.mimeType,
		formatBytes(data.bytes),
		`${data.totalMs} ms`,
	];
	if (data.partial) parts.push(`partial: ${data.failedSteps} failed`);
	const download = document.createElement("a");
	const extension = (data.mimeType || "image/png").split("/")[1];
	download.href = src;
	download.download = `rendered.${extension}`;
	download.textContent = "Download";
	ui.renderedCaption.replaceChildren(`${parts.join(" · ")} · `, download);
}

function showRenderError(data) {
	setRendering(false);
	ui.renderedCaption.textContent =
		data.error?.code === "CANCELLED"
			? `Render cancelled (stage: ${data.error.details?.stage}).`
			: `Error ${data.error?.code}: ${data.error?.message}`;
}

/** Messages of the active render update "Rendered". */
function onRenderMessage(data) {
	if (data?.action !== "render" || data.requestId !== render.activeId) return;
	if (data.status === "progress") {
		if (data.phase === "render" && data.totalSteps > 0) {
			ui.renderProgress.value = Math.min(
				1,
				(data.step + data.progress) / data.totalSteps,
			);
		}
		return;
	}
	if (data.status === "success") showRenderResult(data);
	else if (data.status === "error") showRenderError(data);
	render.activeId = null;
}

function onRenderSubmit(event) {
	event.preventDefault();
	if (!render.file) {
		setStatus("Choose an image in Original first.");
		ui.fileInput.focus();
		return;
	}
	if (!ui.renderForm.checkValidity()) {
		ui.renderForm.reportValidity();
		return;
	}
	if (
		ui.renderForm.elements.includeSetup.checked &&
		!ui.setupForm.checkValidity()
	) {
		document.querySelector("#action-setup").checked = true;
		showPanel("setup");
		ui.setupForm.reportValidity();
		setStatus("Fix the setup options before sending them with the render.");
		return;
	}
	const message = buildRenderMessage();
	resetRendered();
	render.activeId = send(message);
	setRendering(true, message.reportProgress);
}

function initRenderPanel() {
	addOperation();
	initImageDialog();
	ui.operationsList.addEventListener("click", onOperationClick);
	ui.addOperation.addEventListener("click", () => {
		addOperation();
		ui.operationsList.lastElementChild
			.querySelector('[data-name="model"]')
			.focus();
	});
	ui.renderForm.addEventListener("input", onRenderChange);
	ui.renderForm.addEventListener("change", onRenderChange);
	ui.renderForm.addEventListener("submit", onRenderSubmit);

	ui.fileInput.addEventListener("change", () => {
		chooseFile(ui.fileInput.files[0]);
		ui.fileInput.value = ""; // choosing the same file again still triggers change
	});
	ui.dropZone.addEventListener("dragover", (event) => {
		event.preventDefault(); // allows dropping
		event.dataTransfer.dropEffect = "copy";
		ui.dropZone.classList.add("dragging");
	});
	ui.dropZone.addEventListener("dragleave", (event) => {
		if (!ui.dropZone.contains(event.relatedTarget)) {
			ui.dropZone.classList.remove("dragging");
		}
	});
	ui.dropZone.addEventListener("drop", (event) => {
		event.preventDefault();
		ui.dropZone.classList.remove("dragging");
		chooseFile(event.dataTransfer.files[0]);
	});
}

// ─── Toolbar ─────────────────────────────────────────────────────────────────

function showPanel(action) {
	for (const panel of ui.panels) panel.hidden = panel.dataset.action !== action;
}

// ─── Init ────────────────────────────────────────────────────────────────────

function init() {
	renderModelGroups(ui.modelsGroups, "preloadModels", "model", onSetupChange);
	renderModelGroups(
		ui.probeModelsGroups,
		"models",
		"probe-model",
		onProbeChange,
	);
	initRenderPanel();
	onSetupChange();

	ui.setupForm.addEventListener("input", onSetupChange);
	ui.setupForm.addEventListener("change", onSetupChange);
	ui.setupForm.addEventListener("submit", onSetupSubmit);
	ui.modelsClear.addEventListener("click", () =>
		clearModelPicker(ui.modelsGroups, onSetupChange),
	);

	ui.probeForm.addEventListener("input", onProbeChange);
	ui.probeForm.addEventListener("change", onProbeChange);
	ui.probeForm.addEventListener("submit", onProbeSubmit);
	ui.cancelProbe.addEventListener("click", () => cancelRequest("probe"));
	ui.cancelRender.addEventListener("click", () => cancelRequest("render"));
	ui.probeModelsClear.addEventListener("click", () =>
		clearModelPicker(ui.probeModelsGroups, onProbeChange),
	);

	for (const radio of ui.actionRadios) {
		radio.addEventListener("change", () => showPanel(radio.value));
	}
	showPanel(document.querySelector('input[name="action"]:checked').value);

	for (const button of document.querySelectorAll("button[data-copy]")) {
		button.addEventListener("click", () => {
			copyText(
				document.getElementById(button.dataset.copy).textContent,
				button,
			);
		});
	}

	ui.recreate.addEventListener("click", recreateWorker);
	ui.clearLog.addEventListener("click", () => {
		ui.log.replaceChildren();
		setStatus("Log cleared.");
	});
	for (const input of ui.filters)
		input.addEventListener("change", applyFilters);
	for (const radio of ui.orderRadios)
		radio.addEventListener("change", applyOrder);
	ui.log.dataset.order = logOrder();

	createWorker();
}

init();
