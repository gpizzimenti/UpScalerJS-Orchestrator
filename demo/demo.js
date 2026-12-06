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
	/** requestId -> { action, sentAt } for requests without a final answer yet */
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
	ui.runSetup.disabled = app.pending.size > 0;
	ui.runProbe.disabled = app.pending.size > 0;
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
}

function onWorkerMessage(data) {
	const info = app.pending.get(data?.requestId);
	const elapsed = info ? Math.round(performance.now() - info.sentAt) : null;

	addEntry(data?.status || "received", data, elapsed);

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
	onProbeChange(); // the probe message may embed the setup options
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
