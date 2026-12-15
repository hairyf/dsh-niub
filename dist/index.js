import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// src/errors.ts
function errorOf(name, code, message) {
	const error = new Error(message);
	error.name = name;
	error.code = code;
	return error;
}
const argsError = (violations) => errorOf("ToolArgsError", "INVALID_ARGS", `invalid arguments: ${violations.join("; ")}`);
const contextError = (message) => errorOf("ToolContextUnavailableError", "TOOL_CONTEXT_UNAVAILABLE", message);
const escalationError = (message, code) => errorOf("SandboxEscalationError", code, message);
const abortedError = () => errorOf("AbortError", "ABORTED", "tool call aborted");
const messageOf = (error) => error instanceof Error && error.message.length > 0 ? error.message : String(error);
// src/executor.ts
const EMPTY_READER = { readFrom: (fromByte) => ({
	text: "",
	nextOffset: fromByte,
	lossy: false
}) };
function collectOutput(reader) {
	const read = reader.readFrom(0);
	return {
		text: read.text,
		truncated: read.lossy,
		...read.spillPath !== void 0 ? { spillPath: read.spillPath } : {}
	};
}
function createExecution(subprocess, niuPath, request) {
	if (request.signal?.aborted === true) throw abortedError();
	const stdoutMaxBytes = request.stdoutMaxBytes ?? 64e3;
	const maxSpillBytes = request.maxSpillBytes ?? 67108864;
	const graceMs = request.graceMs ?? 3e3;
	const controller = new AbortController();
	const stream = {
		maxBytes: stdoutMaxBytes,
		spill: { maxBytes: maxSpillBytes }
	};
	let handle;
	try {
		handle = subprocess.spawn({
			argv: request.argvOverride === void 0 ? [
				niuPath,
				"-c",
				request.command
			] : [...request.argvOverride],
			cwd: request.cwd,
			stdio: {
				stdin: "ignore",
				stdout: stream,
				stderr: stream
			},
			graceMs,
			signal: controller.signal,
			env: request.env
		});
	} catch (error) {
		throw new Error(`bash could not start (Niubash at ${niuPath}): ${messageOf(error)}`, { cause: error });
	}
	const stdout = handle.collected.stdout ?? EMPTY_READER;
	const stderr = handle.collected.stderr ?? EMPTY_READER;
	let status = "running";
	let exitCode = null;
	let exitSignal = null;
	let timedOut = false;
	let aborted = false;
	let killed = false;
	let settled = false;
	let failure;
	const stop = () => {
		try {
			controller.abort();
		} catch {}
		try {
			handle.terminate();
		} catch {}
	};
	const onAbort = () => {
		if (!timedOut && !settled) {
			aborted = true;
			stop();
		}
	};
	const timer = request.onExpiry === "kill" ? setTimeout(() => {
		if (!aborted && !killed && !settled) {
			timedOut = true;
			stop();
		}
	}, request.timeoutMs) : void 0;
	timer?.unref?.();
	request.signal?.addEventListener("abort", onAbort, { once: true });
	const done = handle.done.then((outcome) => {
		exitCode = outcome.exitCode;
		exitSignal = outcome.signal;
		status = timedOut || aborted || killed ? "killed" : "completed";
	}, (error) => {
		if (!timedOut && !aborted && !killed) failure = new Error(`bash execution failed (Niubash at ${niuPath}): ${messageOf(error)}`, { cause: error });
		status = "killed";
	}).finally(() => {
		settled = true;
		if (timer !== void 0) clearTimeout(timer);
		request.signal?.removeEventListener("abort", onAbort);
	});
	return {
		done,
		get status() {
			return status;
		},
		get exitCode() {
			return exitCode;
		},
		get signal() {
			return exitSignal;
		},
		get timedOut() {
			return timedOut;
		},
		get aborted() {
			return aborted;
		},
		get failure() {
			return failure;
		},
		observed: {
			stdout,
			stderr
		},
		kill() {
			if (!settled) {
				killed = true;
				stop();
			}
		},
		async result() {
			await done;
			if (failure !== void 0) throw failure;
			return {
				cwd: request.cwd,
				exitCode,
				signal: exitSignal,
				timedOut,
				aborted,
				timeoutMs: request.timeoutMs,
				stdout: collectOutput(stdout),
				stderr: collectOutput(stderr)
			};
		}
	};
}
function processSources(getExecution) {
	return ["stdout", "stderr"].map((channel) => ({
		channel,
		read(fromByte) {
			const execution = getExecution();
			return execution === void 0 ? {
				text: "",
				nextOffset: fromByte,
				lossy: false
			} : execution.observed[channel].readFrom(fromByte);
		}
	}));
}
function processOutcome(execution) {
	if (execution.failure !== void 0) return {
		status: "failed",
		detail: execution.failure.message
	};
	if (execution.status === "killed") return {
		status: "killed",
		detail: execution.signal !== null ? `signal: ${execution.signal}` : "killed before exit"
	};
	return {
		status: "completed",
		detail: `exit code: ${execution.exitCode ?? "null"}`
	};
}
function processJob(start, outcome) {
	const controller = new AbortController();
	let execution;
	let failure;
	return {
		cancel(reason) {
			if (!controller.signal.aborted) {
				controller.abort(reason);
				execution?.kill();
			}
		},
		done: (async () => {
			try {
				execution = await start(controller.signal);
				try {
					if (controller.signal.aborted) execution.kill();
				} finally {
					await execution.done;
				}
				return outcome(execution);
			} catch (error) {
				if (controller.signal.aborted && execution === void 0) return {
					status: "killed",
					detail: messageOf(error)
				};
				failure = { error };
				return {
					status: "failed",
					detail: messageOf(error)
				};
			}
		})(),
		failure: () => failure
	};
}
// src/niubash.ts
const VENDOR_DIR = fileURLToPath(new URL("../vendor/", import.meta.url));
const NIU_PATH = join(VENDOR_DIR, "niu.exe");
const EXEC_DEFAULTS = {
	timeoutMs: 12e4,
	maxTimeoutMs: 6e5,
	stdoutMaxBytes: 64e3,
	maxSpillBytes: 67108864,
	graceMs: 3e3
};
const WINUX = join(VENDOR_DIR, "winuxcmd");
const WINUX_READY = join(WINUX, ".complete");
const WINUX_LS = join(WINUX, "usr", "bin", "ls.exe");
const WINUX_ARCHIVE = join(VENDOR_DIR, "winuxcmd.tar.gz");
function ensureVendoredCommands() {
	if (existsSync(WINUX_READY) && existsSync(WINUX_LS)) return WINUX;
	try {
		for (const entry of readdirSync(VENDOR_DIR)) if (entry.startsWith("winuxcmd.expand-")) rmSync(join(VENDOR_DIR, entry), {
			recursive: true,
			force: true
		});
	} catch {}
	if (!existsSync(WINUX_ARCHIVE)) return void 0;
	const staging = join(VENDOR_DIR, `winuxcmd.expand-${process.pid}-${Date.now()}`);
	try {
		mkdirSync(staging, { recursive: true });
		const root = process.env.SystemRoot ?? process.env.windir;
		const systemTar = root === void 0 ? void 0 : join(root, "System32", "tar.exe");
		const tar = systemTar !== void 0 && existsSync(systemTar) ? systemTar : "tar";
		execFileSync(tar, [
			"-xzf",
			WINUX_ARCHIVE,
			"-C",
			staging
		], {
			stdio: "ignore",
			windowsHide: true
		});
		if (!existsSync(join(staging, "usr", "bin", "ls.exe"))) return void 0;
		writeFileSync(join(staging, ".complete"), `${WINUX_ARCHIVE}\n`);
		if (!(existsSync(WINUX_READY) && existsSync(WINUX_LS))) {
			rmSync(WINUX, {
				recursive: true,
				force: true
			});
			renameSync(staging, WINUX);
		}
		rmSync(staging, {
			recursive: true,
			force: true
		});
	} catch {
		rmSync(staging, {
			recursive: true,
			force: true
		});
	}
	return existsSync(WINUX_READY) && existsSync(WINUX_LS) ? WINUX : void 0;
}
function stripMatchingQuotes(value) {
	const trimmed = value.trim();
	return trimmed.length >= 2 && (trimmed[0] === "\"" && trimmed.at(-1) === "\"" || trimmed[0] === "'" && trimmed.at(-1) === "'") ? trimmed.slice(1, -1).trim() : trimmed;
}
function pathKey(path) {
	return normalize(path).replaceAll("/", "\\").toLowerCase();
}
const CLEARED_ENV_KEYS = [
	"PWD",
	"OLDPWD",
	"MSYSTEM",
	"MSYS2_PATH_TYPE",
	"BASH_ENV",
	"ENV",
	"CDPATH",
	"GLOBIGNORE",
	"POSIXLY_CORRECT",
	"SHELLOPTS",
	"BASHOPTS",
	"BASH_COMPAT",
	"BASH_XTRACEFD",
	"PS4",
	"PROMPT_COMMAND",
	"IFS"
];
function composeEnv(inherited, dshEnv) {
	const dirs = [
		VENDOR_DIR,
		WINUX,
		join(WINUX, "bin"),
		join(WINUX, "usr", "bin"),
		join(WINUX, "usr", "local", "bin")
	].filter(existsSync);
	const seen = /* @__PURE__ */ new Set(), parts = [];
	for (const raw of [...dirs, ...(inherited.PATH ?? inherited.Path ?? "").split(";")]) {
		const entry = stripMatchingQuotes(raw);
		const key = pathKey(entry);
		if (entry.length === 0 || seen.has(key)) continue;
		seen.add(key);
		parts.push(entry);
	}
	const env = {
		NO_COLOR: "1",
		TERM: "dumb",
		PAGER: "cat",
		GIT_PAGER: "cat",
		CHERE_INVOKING: "1",
		PATH: parts.join(";")
	};
	for (const key of CLEARED_ENV_KEYS) env[key] = void 0;
	for (const key of Object.keys(inherited)) if (/^BASH_FUNC_/i.test(key)) env[key] = void 0;
	return {
		...env,
		...dshEnv
	};
}
function isWindowsAbsolute(path) {
	return /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith("\\\\");
}
function assertDirectory(path) {
	const absolute = normalize(path);
	let stats;
	try {
		stats = statSync(absolute);
	} catch {
		throw new Error(`workdir does not exist or is not accessible: ${absolute}`);
	}
	if (!stats.isDirectory()) throw new Error(`workdir is not a directory: ${absolute}`);
	return absolute;
}
function resolveWorkdir(requested, sessionCwd) {
	const base = sessionCwd !== void 0 && sessionCwd.length > 0 ? sessionCwd : process.cwd();
	if (requested === void 0 || requested.trim().length === 0) return assertDirectory(base);
	const value = stripMatchingQuotes(requested);
	if (isWindowsAbsolute(value)) return assertDirectory(value);
	if (/^[a-zA-Z]:/.test(value)) throw new Error(`workdir ${JSON.stringify(value)} is drive-relative; use an absolute path such as C:\\... or a path relative to the session cwd`);
	if (value.startsWith("/")) {
		let mapped;
		if (value === "~" || value.startsWith("~/")) mapped = resolve(homedir(), value.slice(2).replaceAll("/", "\\"));
		else if (value === "/tmp" || value.startsWith("/tmp/")) mapped = resolve(tmpdir(), value.slice(5).replaceAll("/", "\\"));
		else {
			const match = /^\/(?:cygdrive\/)?([a-zA-Z])(?:\/(.*))?$/.exec(value);
			if (match?.[1] !== void 0) mapped = `${match[1].toUpperCase()}:\\${(match[2] ?? "").replaceAll("/", "\\")}`;
		}
		if (mapped === void 0) throw new Error(`workdir ${JSON.stringify(value)} is an absolute POSIX path without a drive mapping; use a Windows path (C:\\...), /c, /d, /tmp, or ~`);
		return assertDirectory(mapped);
	}
	return assertDirectory(resolve(base, value));
}
// src/render.ts
function streamText(output) {
	if (!output.truncated) return output.text;
	const notice = `[output truncated; full output: ${output.spillPath ?? "(unavailable)"}]`;
	return output.text.length === 0 ? notice : `${output.text}\n${notice}`;
}
function renderResult(result) {
	let body = streamText(result.stdout);
	const err = streamText(result.stderr);
	if (err.length > 0) body += `${body.length > 0 && !body.endsWith("\n") ? "\n" : ""}[stderr]\n${err}`;
	if (body.length === 0) body = "(no output)";
	const markers = [];
	if (result.sandbox?.denied === true) markers.push(`[sandbox: file access denied under ${result.sandbox.mode} mode]`);
	if (result.timedOut) markers.push(`[timed out after ${result.timeoutMs}ms]`);
	if (result.stopped !== void 0) markers.push(`[stopped: ${result.stopped}]`);
	if (result.signal !== null) markers.push(`[killed by signal: ${result.signal}]`);
	else if (result.exitCode === null) markers.push("[exit code: null]");
	else if (result.exitCode !== 0) markers.push(`[exit code: ${result.exitCode}]`);
	return markers.length === 0 ? body : `${body}${body.endsWith("\n") ? "" : "\n"}${markers.join("\n")}`;
}
function renderPromoted(promoted) {
	return `${promoted.output.length > 0 && !promoted.output.endsWith("\n") ? `${promoted.output}\n` : promoted.output}[still running after ${promoted.timeoutMs}ms; moved to background job ${promoted.jobId}]`;
}
function ringDelta(chunks) {
	const join = (stderr) => chunks.filter((chunk) => chunk.channel === "stderr" === stderr).map((chunk) => chunk.text).join("");
	const out = join(false);
	const err = join(true);
	return out + (err.length > 0 ? `${out.length > 0 && !out.endsWith("\n") ? "\n" : ""}[stderr]\n${err}` : "");
}
function parseExitStatus(text) {
	const signal = /\n\[killed by signal: ([^\]\n]+)\]$/.exec(text);
	if (signal?.[1] !== void 0) return {
		body: text.slice(0, signal.index),
		signal: signal[1]
	};
	const exit = /\n\[exit code: (-?\d+|null)\]$/.exec(text);
	if (exit?.[1] !== void 0) return exit[1] === "null" ? { body: text.slice(0, exit.index) } : {
		body: text.slice(0, exit.index),
		exitCode: Number(exit[1])
	};
	const legacy = /\n\[exit status unavailable\]$/.exec(text);
	return legacy === null ? { body: text } : { body: text.slice(0, legacy.index) };
}
// src/tool.ts
const TOOL_NAME = "bash";
const TOOL_BASH_GUIDANCE = "Check the [exit code: N] marker on every bash result; investigate failures before moving on.";
const BACKGROUND_UNAVAILABLE = "background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs";
const MODES = [
	"read-only",
	"workspace-write",
	"danger-full-access"
];
const TARGETS = ["workspace-write", "danger-full-access"];
const WIDER = {
	"read-only": TARGETS,
	"workspace-write": ["danger-full-access"],
	"danger-full-access": []
};
const STR_FIELDS = [
	"description",
	"command",
	"workdir",
	"justification",
	"sandbox_permissions"
];
const REQUIRED_FIELDS = ["description", "command"];
function read$1(ctx, name) {
	try {
		const value = ctx?.get(name);
		return value === void 0 || value === null ? void 0 : value;
	} catch {
		return;
	}
}
function parseBashArgs(raw) {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw argsError(["arguments must be an object"]);
	const r = raw;
	const bad = [];
	for (const key of REQUIRED_FIELDS) if (r[key] === void 0) bad.push(`missing required property "${key}"`);
	for (const key of STR_FIELDS) if (r[key] !== void 0 && typeof r[key] !== "string") bad.push(`"${key}" must be a string`);
	if (r.timeoutMs !== void 0 && typeof r.timeoutMs !== "number") bad.push("\"timeoutMs\" must be a number");
	if (r.run_in_background !== void 0 && typeof r.run_in_background !== "boolean") bad.push("\"run_in_background\" must be a boolean");
	if (typeof r.sandbox_permissions === "string" && !TARGETS.includes(r.sandbox_permissions)) bad.push(`"sandbox_permissions" must be one of ${JSON.stringify(TARGETS)}`);
	if (bad.length > 0) throw argsError(bad);
	const description = r.description;
	const command = r.command;
	if (!description.trim()) throw argsError(["invalid description: expected a non-empty string"]);
	if (!command.trim()) throw argsError(["invalid command: expected a non-empty string"]);
	const timeoutMs = r.timeoutMs;
	if (timeoutMs !== void 0 && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) throw argsError([`invalid timeoutMs: expected a positive number, got ${JSON.stringify(timeoutMs)}`]);
	return {
		description,
		command,
		timeoutMs,
		workdir: r.workdir,
		run_in_background: r.run_in_background,
		sandbox_permissions: r.sandbox_permissions,
		justification: r.justification
	};
}
function validateEscalation(args, mode) {
	if (args.sandbox_permissions === mode) return;
	const sandbox = args.sandbox_permissions;
	const raw = args.justification;
	const justification = sandbox === void 0 && raw?.trim() === "" ? void 0 : raw;
	if (sandbox !== void 0 && justification === void 0) throw escalationError("invalid escalation: sandbox_permissions requires a justification", "SANDBOX_ESCALATION_INVALID_ARGUMENT");
	if (justification !== void 0 && sandbox === void 0) throw escalationError("invalid escalation: justification is only valid together with sandbox_permissions", "SANDBOX_ESCALATION_INVALID_ARGUMENT");
	if (justification !== void 0 && !justification.trim()) throw escalationError("invalid justification: expected a non-empty sentence", "SANDBOX_ESCALATION_INVALID_ARGUMENT");
}
function displayReason(mode, justification) {
	const v = (text) => text.replaceAll("{m}", mode).replaceAll("{j}", justification);
	return {
		en: v("Allow this operation with {m} permissions: {j}"),
		zh: v("允许本次操作使用 {m} 权限：{j}"),
		ja: v("{m} 権限でこの操作を許可します：{j}"),
		es: v("Permitir esta operación con permisos {m}: {j}"),
		fr: v("Autoriser cette opération avec les permissions {m} : {j}"),
		de: v("Diesen Vorgang mit {m}-Berechtigungen zulassen: {j}"),
		ru: v("Разрешить эту операцию с правами {m}: {j}"),
		pt: v("Permitir esta operação com permissões {m}: {j}")
	};
}
async function approveEscalation(args, exec, host, effective) {
	const mode = args.sandbox_permissions;
	if (mode === effective) return effective;
	if (!WIDER[effective].includes(mode)) throw escalationError(`sandbox escalation to "${mode}" is not strictly wider than this call's current "${effective}" mode`, "SANDBOX_ESCALATION_INVALID_ARGUMENT");
	const approval = read$1(host, "approval");
	if (approval === void 0 || typeof approval.request !== "function") throw escalationError(`sandbox escalation to "${mode}" requires approval, but no approval service is composed`, "SANDBOX_ESCALATION_UNAVAILABLE");
	if (exec.agent === void 0) throw escalationError(`sandbox escalation to "${mode}" requires approval, but the call has no agent to route it through`, "SANDBOX_ESCALATION_UNAVAILABLE");
	const justification = args.justification ?? "";
	const outcome = await approval.request({
		agent: exec.agent,
		toolName: TOOL_NAME,
		callId: exec.callId,
		signal: exec.signal,
		reason: `escalate sandbox to ${mode}: ${justification}`,
		displayReason: displayReason(mode, justification)
	});
	if (outcome === "allowed-once") return mode;
	if (outcome === "rejected") throw escalationError(`the user rejected escalating this command to "${mode}"; it stays denied, so stop and explain instead of working around it`, "SANDBOX_ESCALATION_REJECTED");
	if (outcome === "cancelled") {
		exec.signal.throwIfAborted();
		throw escalationError(`approval for escalating to "${mode}" was cancelled`, "SANDBOX_ESCALATION_CANCELLED");
	}
	if (outcome === "unavailable") throw escalationError(`sandbox escalation to "${mode}" requires approval, but no approval channel is available`, "SANDBOX_ESCALATION_UNAVAILABLE");
	throw new Error(`unknown approval outcome: ${String(outcome)}`);
}
function bashDescription() {
	return "Execute a bash command (`bash -c`) through Niubash on Windows and return its stdout/stderr. Each call runs in a fresh shell; pass `workdir` instead of using `cd`. Use POSIX paths (`/c/...`, `/d/...`) and `$VAR`; do not use PowerShell syntax or backslash paths. Managed `$DSH_*` variables expose current harness environment facts. Long output is truncated to its tail; the full output is saved to a file whose path is reported when available. Provide `description` before `command` in the arguments. Before any delete or move, verify that the resolved absolute target path is the intended one; never run it against a computed path you have not checked. An unset variable expands to an empty string, so guard variables in such paths with `${VAR:?}`. Bash runs inside the DSH file sandbox for the session mode: under read-only and workspace-write it cannot write outside the workspace, and a blocked write appears as a non-zero exit or stderr error. If the session mode blocks a command, retry once with `sandbox_permissions` (the narrowest wider mode) plus a one-sentence `justification`; the user is asked for approval.";
}
function bashParameters() {
	return {
		type: "object",
		required: ["description", "command"],
		properties: {
			description: {
				type: "string",
				description: "Clear, concise description of what this command does in active voice, 5-10 words (shown in the UI). Examples: \"ls\" → \"List files in current directory\"; \"git status\" → \"Show working tree status\"; \"npm install\" → \"Install package dependencies\"."
			},
			command: {
				type: "string",
				description: "The bash command to execute."
			},
			timeoutMs: {
				type: "number",
				description: "Timeout in milliseconds. The executor applies its configured default and cap; on expiry the command moves to the background as a job instead of being killed."
			},
			workdir: {
				type: "string",
				description: "Working directory for this command. Defaults to the session workspace; a relative path is resolved against it."
			},
			run_in_background: {
				type: "boolean",
				description: "Run in the background and return a job id immediately (collect with job_output, stop with job_kill). No timeout applies."
			},
			sandbox_permissions: {
				type: "string",
				enum: [...TARGETS],
				description: "The narrowest wider sandbox mode for a one-shot retry of the exact command the sandbox just denied; the retry asks the user for approval."
			},
			justification: {
				type: "string",
				description: "Required with sandbox_permissions: one sentence for the user explaining why this exact command needs the wider access. Use the language of the user’s current request."
			}
		}
	};
}
const STREAM_SCHEMA = {
	type: "object",
	additionalProperties: false,
	required: ["text", "truncated"],
	properties: {
		text: { type: "string" },
		truncated: { type: "boolean" },
		spillPath: { type: "string" }
	}
};
const SANDBOX_SCHEMA = {
	type: "object",
	additionalProperties: false,
	required: ["mode", "denied"],
	properties: {
		mode: { type: "string" },
		denied: { type: "boolean" },
		enforcement: { type: "string" },
		runnerFailed: { type: "boolean" }
	}
};
const branch = (required, properties) => ({
	type: "object",
	additionalProperties: false,
	required,
	properties
});
function outputSchema() {
	return { oneOf: [
		branch([
			"kind",
			"jobId",
			"cwd"
		], {
			kind: {
				type: "string",
				const: "background"
			},
			jobId: { type: "string" },
			cwd: { type: "string" }
		}),
		branch([
			"kind",
			"cwd",
			"jobId",
			"timeoutMs",
			"output"
		], {
			kind: {
				type: "string",
				const: "promoted"
			},
			cwd: { type: "string" },
			jobId: { type: "string" },
			timeoutMs: { type: "number" },
			output: { type: "string" }
		}),
		branch([
			"kind",
			"cwd",
			"exitCode",
			"signal",
			"timedOut",
			"aborted",
			"timeoutMs",
			"stdout",
			"stderr"
		], {
			kind: {
				type: "string",
				const: "foreground"
			},
			cwd: { type: "string" },
			exitCode: { oneOf: [{ type: "integer" }, { type: "null" }] },
			signal: { oneOf: [{ type: "string" }, { type: "null" }] },
			timedOut: { type: "boolean" },
			aborted: { type: "boolean" },
			stopped: { type: "string" },
			timeoutMs: { type: "number" },
			stdout: STREAM_SCHEMA,
			stderr: STREAM_SCHEMA,
			sandbox: SANDBOX_SCHEMA
		})
	] };
}
function presentCall(rawArgs) {
	const record = typeof rawArgs === "object" && rawArgs !== null ? rawArgs : {};
	const command = typeof record.command === "string" ? record.command : "";
	const description = typeof record.description === "string" ? record.description : "";
	return record.run_in_background === true ? {
		card: "generic",
		title: command,
		kind: "execute",
		rawInput: command,
		content: [{
			type: "text",
			text: description
		}]
	} : {
		card: "terminal",
		title: command,
		description,
		...typeof record.workdir === "string" ? { cwd: record.workdir } : {}
	};
}
function presentResult(rawArgs, result) {
	const block = result.content.length === 1 ? result.content[0] : void 0;
	if (block === void 0 || block.type !== "text") return void 0;
	const raw = block.text, kind = result.value?.kind;
	if ((typeof rawArgs === "object" && rawArgs !== null ? rawArgs : {}).run_in_background === true || kind === "background" || kind === "promoted" || result.isError === true || /^started background job [^\n]+(?:\n|$)/.test(raw) || /(?:^|\n)\[still running after \d+ms; moved to background job [^\]\n]+\]/.test(raw)) return {
		card: "generic",
		content: [{
			type: "text",
			text: `\`\`\`console\n${raw.replace(/\n+$/, "")}\n\`\`\``
		}]
	};
	const { body, ...exit } = parseExitStatus(raw);
	return {
		card: "terminal",
		output: body,
		...exit
	};
}
function createBashTool(host) {
	const resolvePolicy = (exec) => {
		const service = read$1(host, "sandboxPolicy");
		const policy = typeof service?.resolve === "function" ? service.resolve(exec.agent ? { session: exec.agent.session } : {}) : void 0;
		if (policy === void 0 || policy === null || !MODES.includes(policy.mode) || typeof policy.workspaceRoot !== "string" || !policy.workspaceRoot) throw new Error("sandbox policy is unavailable or invalid; refusing to run bash without a known session mode (read-only / workspace-write / danger-full-access)");
		return policy;
	};
	const resolveCwd = async (exec) => {
		const wd = read$1(host, "workingDirectory");
		let cwd;
		if (exec.agent !== void 0 && typeof wd?.ensure === "function") try {
			cwd = await wd.ensure(exec.agent, exec.signal);
		} catch (error) {
			if (exec.signal.aborted || error instanceof Error && error.name === "AbortError") throw abortedError();
			throw error;
		}
		return cwd ?? exec.agent?.session.header?.cwd ?? process.cwd();
	};
	const launch = async (policy, args, env, cwd, timeoutMs, onExpiry, signal) => {
		let argvOverride;
		if (policy.mode !== "danger-full-access") {
			const sandbox = read$1(host, "sandbox");
			if (typeof sandbox?.confine !== "function") throw new Error(`bash cannot run under ${policy.mode}: ctx.sandbox.confine is unavailable; refusing to run unconfined`);
			try {
				const confined = await sandbox.confine([
					NIU_PATH,
					"-c",
					args.command
				], policy, signal);
				if (!Array.isArray(confined?.argv)) throw new Error("sandbox confinement returned an invalid argv");
				argvOverride = confined.argv;
			} catch (error) {
				if (signal?.aborted) throw abortedError();
				throw error;
			}
		}
		const subprocess = read$1(host, "subprocess");
		if (typeof subprocess?.spawn !== "function") throw new Error("bash cannot run: ctx.subprocess.spawn is unavailable");
		return createExecution(subprocess, NIU_PATH, {
			command: args.command,
			cwd,
			env,
			onExpiry,
			timeoutMs,
			signal,
			...argvOverride !== void 0 ? { argvOverride } : {}
		});
	};
	const startJob = (registry, args, exec, env, cwd, timeoutMs, policy) => {
		let execution, stopped, hooks;
		const owner = exec.agent?.id;
		return {
			id: registry.start({
				kind: "bash",
				label: args.command,
				...owner !== void 0 ? { owner } : {},
				toolCall: {
					callId: exec.callId,
					rootCallId: exec.rootCallId ?? exec.callId
				},
				output: processSources(() => execution),
				run: () => {
					const job = processJob(async (signal) => {
						execution = await launch(policy, args, env, cwd, timeoutMs, "none", signal);
						return execution;
					}, processOutcome);
					hooks = job;
					return {
						done: job.done,
						cancel: (reason) => {
							if (reason !== void 0) stopped = reason;
							job.cancel(reason);
						}
					};
				}
			}),
			process: () => execution,
			stopped: () => stopped,
			failure: () => hooks?.failure()
		};
	};
	const stopJob = async (registry, id, owner, reason) => {
		try {
			registry.kill(id, owner, reason);
		} catch {}
		try {
			const view = await registry.wait(id, 1e4, owner);
			if (view.status !== "running" && view.status !== "stopping") try {
				registry.remove(id, owner);
			} catch {}
		} catch {}
	};
	const waitOnJob = async (registry, attached, exec, timeoutMs, cwd, policy) => {
		const owner = exec.agent?.id;
		let view;
		try {
			view = await registry.wait(attached.id, timeoutMs, owner, exec.signal);
		} catch (error) {
			await stopJob(registry, attached.id, owner, "tool call aborted");
			if (exec.signal.aborted || error instanceof Error && error.name === "AbortError") throw abortedError();
			throw error instanceof Error ? error : new Error(String(error));
		}
		if (view.status === "running" || view.status === "stopping") {
			if (attached.process() === void 0) {
				await stopJob(registry, attached.id, owner, "timed out during preparation");
				return {
					kind: "foreground",
					cwd,
					exitCode: null,
					signal: null,
					timedOut: true,
					aborted: false,
					timeoutMs,
					stdout: {
						text: "",
						truncated: false
					},
					stderr: {
						text: "",
						truncated: false
					},
					sandbox: {
						mode: policy.mode,
						denied: false
					}
				};
			}
			const read = registry.read(attached.id, owner), output = ringDelta(read.chunks), spill = read.job.output.spillPaths ?? [];
			const loss = read.lossy ? `[some output was dropped from memory; full output: ${spill.length > 0 ? spill.join(", ") : "(unavailable)"}]` : "";
			return {
				kind: "promoted",
				cwd,
				jobId: attached.id,
				timeoutMs,
				output: output + (loss.length > 0 ? `${output.length > 0 && !output.endsWith("\n") ? "\n" : ""}${loss}` : "")
			};
		}
		try {
			registry.remove(attached.id, owner);
		} catch {}
		const execution = attached.process();
		if (execution === void 0) {
			const failure = attached.failure();
			if (failure !== void 0) throw failure.error;
			throw new Error(view.detail ?? "the bash job failed before its process was published");
		}
		const result = await execution.result(), stopped = attached.stopped();
		return {
			kind: "foreground",
			...result,
			...stopped !== void 0 ? { stopped } : {},
			sandbox: {
				mode: policy.mode,
				denied: false
			}
		};
	};
	return {
		name: TOOL_NAME,
		description: bashDescription(),
		parameters: bashParameters(),
		output: {
			schema: outputSchema(),
			render(_args, value) {
				const typed = value;
				return [{
					type: "text",
					text: typed.kind === "background" ? `started background job ${typed.jobId}` : typed.kind === "promoted" ? renderPromoted(typed) : renderResult(typed)
				}];
			},
			presentationMeta(_args, value) {
				const cwd = value?.cwd;
				return typeof cwd === "string" ? { cwd } : void 0;
			}
		},
		async execute(rawArgs, exec) {
			const args = parseBashArgs(rawArgs);
			const standing = resolvePolicy(exec);
			validateEscalation(args, standing.mode);
			const approved = args.sandbox_permissions !== void 0 && args.justification !== void 0 ? await approveEscalation(args, exec, host, standing.mode) : void 0;
			const policy = approved === void 0 ? standing : {
				...standing,
				mode: approved
			};
			const cwd = resolveWorkdir(args.workdir, await resolveCwd(exec));
			if (ensureVendoredCommands() === void 0) host.logger?.warn?.("bash: bundled winuxcmd could not be expanded; only shell builtins are available");
			const shellEnv = read$1(host, "shellEnv");
			const env = composeEnv(process.env, shellEnv !== void 0 && typeof shellEnv.collect === "function" ? shellEnv.collect(exec) : {});
			const timeoutMs = args.timeoutMs === void 0 ? EXEC_DEFAULTS.timeoutMs : Math.min(args.timeoutMs, EXEC_DEFAULTS.maxTimeoutMs);
			const rawJobs = read$1(host, "jobs");
			const jobs = rawJobs !== void 0 && [
				"start",
				"wait",
				"read",
				"kill",
				"remove"
			].every((key) => typeof rawJobs[key] === "function") ? rawJobs : void 0;
			if (args.run_in_background === true) {
				if (jobs === void 0) throw contextError(BACKGROUND_UNAVAILABLE);
				if (exec.signal.aborted) throw abortedError();
				return {
					kind: "background",
					jobId: startJob(jobs, args, exec, env, cwd, timeoutMs, policy).id,
					cwd
				};
			}
			if (jobs !== void 0) {
				let attached;
				try {
					attached = startJob(jobs, args, exec, env, cwd, timeoutMs, policy);
				} catch (error) {
					host.logger?.warn?.(`bash: job registration refused, running in the foreground with the timeout kill instead: ${messageOf(error)}`);
				}
				if (attached !== void 0) return waitOnJob(jobs, attached, exec, timeoutMs, cwd, policy);
			}
			const result = await (await launch(policy, args, env, cwd, timeoutMs, "kill", exec.signal)).result();
			if (result.aborted) throw abortedError();
			return {
				kind: "foreground",
				...result,
				sandbox: {
					mode: policy.mode,
					denied: false
				}
			};
		},
		presentCall,
		presentResult
	};
}
// src/index.ts
const name = "dsh-niub";
const inject = ["tools", "systemPrompt"];
const PWSH_TOOL_NAMES = ["pwsh", "pwsh_persistent"];
function read(ctx, service) {
	try {
		const value = ctx?.get(service);
		return value === void 0 || value === null ? void 0 : value;
	} catch {
		return;
	}
}
function order(prompt, section, fallback) {
	try {
		const value = prompt.getSectionOrder(section);
		return typeof value === "number" && Number.isFinite(value) ? value : fallback;
	} catch {
		return fallback;
	}
}
function warn(ctx, message, error) {
	ctx.logger?.warn?.(`${message}: ${messageOf(error)}`);
}
function agentOf(payload) {
	const agent = typeof payload === "object" && payload !== null ? payload.agent : void 0;
	if (typeof agent !== "object" || agent === null) return void 0;
	const record = agent;
	return typeof record.id === "string" && typeof record.ctx === "object" && record.ctx !== null ? {
		id: record.id,
		ctx: record.ctx
	} : void 0;
}
function apply(ctx) {
	if (process.platform !== "win32") return;
	const tools = read(ctx, "tools");
	if (tools !== void 0 && typeof tools.register === "function") try {
		tools.register(createBashTool(ctx));
	} catch (error) {
		warn(ctx, "dsh-niub: failed to register bash", error);
	}
	const prompt = read(ctx, "systemPrompt");
	if (prompt !== void 0 && typeof prompt.section === "function") try {
		prompt.section({
			name: "tool:bash",
			order: order(prompt, "TOOL_BASH", 1e3),
			text: TOOL_BASH_GUIDANCE
		});
	} catch (error) {
		warn(ctx, "dsh-niub: failed to register the bash prompt section", error);
	}
	if (typeof ctx.on !== "function") return;
	ctx.on("agent/created", (payload) => {
		try {
			const agent = agentOf(payload);
			if (agent === void 0) return;
			const agentTools = read(agent.ctx, "tools");
			if (agentTools !== void 0 && typeof agentTools.restrict === "function") try {
				agentTools.restrict({ deny: [...PWSH_TOOL_NAMES] });
			} catch (error) {
				warn(ctx, `dsh-niub: could not hide pwsh for agent ${agent.id}`, error);
			}
			const agentPrompt = read(agent.ctx, "systemPrompt");
			if (agentPrompt !== void 0 && typeof agentPrompt.section === "function") try {
				agentPrompt.section({
					name: "tool:pwsh",
					order: order(agentPrompt, "TOOL_PWSH", 1010),
					text: ""
				});
			} catch (error) {
				warn(ctx, `dsh-niub: could not hide the pwsh prompt section for agent ${agent.id}`, error);
			}
		} catch (error) {
			warn(ctx, "dsh-niub: agent/created listener failed", error);
		}
	});
}
export { PWSH_TOOL_NAMES, apply, inject, name };
