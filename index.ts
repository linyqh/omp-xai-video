import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { DEFAULT_XAI_BASE_URL, generateXaiVideo, sanitizeMessage, type VideoRequest, type XaiCredentials } from "./src/xai";

const DEFAULT_MODEL = "grok-imagine-video";
const PRO_MODEL = "grok-imagine-video-1.5";
const LITE_MODEL = "grok-imagine-video-1.5-lite";
const DEFAULT_DURATION = 8;
/** `xai-video` is a models.yml provider reserved for this tool, so a relay can serve video without rerouting xAI chat. */
const XAI_PROVIDERS = ["xai-video", "xai", "xai-oauth"] as const;

const DESCRIPTION = [
	"Generate a short video with xAI Grok Imagine and save it as an MP4 file.",
	"Each call submits a paid generation job (billed per output second); call it once per requested video and never retry a call that reported a job id.",
	"Use `image` for the first frame, `last_frame` for the ending, and `keyframes` for timed images. Repeat the first image as the last to make a loop.",
	"Use `reference_images` for visual guidance, not fixed frames. All images accept public URLs, base64 data URLs, or local PNG/JPEG/WebP paths.",
	"References, last_frame or keyframes select grok-imagine-video-1.5 by default (up to 720p). Text or first frame alone also supports 1080p on 1.5.",
	"Generation usually takes 20 seconds to a few minutes.",
].join("\n");

interface VideoToolDetails {
	provider?: string;
	model?: string;
	jobId?: string;
	path?: string;
	bytes?: number;
	costUsd?: number;
	videoUrl?: string;
}

function textResult(text: string, details: VideoToolDetails, isError = false) {
	return { content: [{ type: "text" as const, text }], details, ...(isError && { isError: true }) };
}

function expandPath(input: string, cwd: string): string {
	const home = os.homedir();
	if (input === "~") return home;
	if (input.startsWith("~/")) return path.join(home, input.slice(2));
	return path.resolve(cwd, input);
}

function displayPath(absolute: string, cwd: string): string {
	const relative = path.relative(cwd, absolute);
	if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) return relative;
	const home = os.homedir();
	return absolute.startsWith(`${home}${path.sep}`) ? `~${absolute.slice(home.length)}` : absolute;
}

function sniffImageMime(bytes: Uint8Array): string | undefined {
	if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
	const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
	if (bytes.length >= 12 && tag(0) === "RIFF" && tag(8) === "WEBP") return "image/webp";
	return undefined;
}

/** Remote images go directly to xAI; local images are inlined. */
async function resolveImage(input: string, cwd: string): Promise<string> {
	if (/^https?:\/\//i.test(input)) {
		if (!URL.canParse(input)) throw new Error("invalid image URL");
		return input;
	}
	if (input.startsWith("data:")) {
		if (/^data:image\/(png|jpeg|webp);base64,[a-z0-9+/]+={0,2}$/i.test(input)) return input;
		throw new Error("image data URLs must be base64 PNG, JPEG, or WebP");
	}
	const file = expandPath(input, cwd);
	let bytes: Uint8Array;
	try {
		bytes = await Bun.file(file).bytes();
	} catch (error) {
		throw new Error(`cannot read image ${displayPath(file, cwd)}: ${sanitizeMessage(String(error))}`);
	}
	const mime = sniffImageMime(bytes);
	if (!mime) throw new Error(`image ${displayPath(file, cwd)} is not a PNG, JPEG, or WebP file`);
	return `data:${mime};base64,${bytes.toBase64()}`;
}

function videoParameters(T: ExtensionAPI["typebox"]["Type"]) {
	const source = T.String({ minLength: 1 });
	return T.Object({
		prompt: T.String({ minLength: 1, description: "What the video should show, including motion and camera direction." }),
		image: T.Optional(T.String({ minLength: 1, description: "First frame. With references, this takes <IMAGE_0>." })),
		last_frame: T.Optional(T.String({ minLength: 1, description: "Pin the final frame, with or without an opening image." })),
		reference_images: T.Optional(
			T.Array(source, {
				minItems: 1,
				maxItems: 14,
				description: "Ordered references: use <IMAGE_0>, <IMAGE_1>, ... in the prompt. Start at <IMAGE_1> if image is set.",
			}),
		),
		keyframes: T.Optional(
			T.Array(T.Object({ image: source, timestamp_s: T.Number({ exclusiveMinimum: 0 }) }), {
				minItems: 1,
				maxItems: 4,
				description: "Pin up to 4 images strictly inside the clip, in distinct 1/3-second slots.",
			}),
		),
		duration: T.Optional(T.Integer({ minimum: 1, maximum: 15, description: "Length in whole seconds (1-15, default 8)." })),
		aspect_ratio: T.Optional(T.Enum(["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3"])),
		resolution: T.Optional(T.Enum(["480p", "720p", "1080p"])),
		model: T.Optional(
			T.String({
				pattern: "\\S",
				description: `Defaults to ${DEFAULT_MODEL}, or ${PRO_MODEL} for references, frame controls or 1080p.`,
			}),
		),
		output_path: T.Optional(
			T.String({
				description: "Where to save the MP4, relative to the working directory. Defaults to xai-video-<job>.mp4.",
			}),
		),
	});
}

interface VideoParams {
	prompt: string;
	image?: string;
	last_frame?: string;
	reference_images?: string[];
	keyframes?: { image: string; timestamp_s: number }[];
	duration?: number;
	aspect_ratio?: string;
	resolution?: string;
	model?: string;
}

function selectModel(params: VideoParams): string {
	const { reference_images: references, image, last_frame, keyframes, resolution, duration = DEFAULT_DURATION } = params;
	const referenceMode = references !== undefined || last_frame !== undefined || keyframes !== undefined;
	const model = params.model ?? (referenceMode || resolution === "1080p" ? PRO_MODEL : DEFAULT_MODEL);
	if (resolution === "1080p" && (referenceMode || model === DEFAULT_MODEL)) {
		throw new Error("1080p requires text or a first frame alone on a 1.5 model; choose 720p instead");
	}
	if (referenceMode && model === LITE_MODEL) throw new Error(`${LITE_MODEL} does not support reference mode; use ${PRO_MODEL}`);
	if (model === DEFAULT_MODEL) {
		if (last_frame !== undefined || keyframes || (references && image !== undefined)) {
			throw new Error(`Pinning frames in reference mode requires ${PRO_MODEL}`);
		}
		if (references && (references.length > 7 || duration > 10)) {
			throw new Error(`${DEFAULT_MODEL} supports at most 7 references and 10 seconds in reference mode; use ${PRO_MODEL}`);
		}
	}
	return model;
}

async function prepareRequest(params: VideoParams, cwd: string): Promise<VideoRequest> {
	if (!params.prompt.trim()) throw new Error("prompt must not be blank");
	const model = selectModel(params);
	if (params.keyframes) {
		const duration = params.duration ?? DEFAULT_DURATION;
		// xAI rounds anchors to thirds of a second. A pin also occupies its endpoint.
		const slots = new Set<number>();
		if (params.image !== undefined) slots.add(0);
		if (params.last_frame !== undefined) slots.add(duration * 3);
		for (const { timestamp_s: time } of params.keyframes) {
			if (!(time > 0 && time < duration)) {
				throw new Error(`keyframe timestamp_s must be between 0 and ${duration} (exclusive)`);
			}
			const slot = Math.round(time * 3);
			if (slots.has(slot)) throw new Error("Frame times must occupy distinct 1/3-second slots");
			slots.add(slot);
		}
	}

	const request: VideoRequest = {
		model,
		prompt: params.prompt,
		duration: params.duration,
		aspectRatio: params.aspect_ratio,
		resolution: params.resolution,
	};
	// Read local files one at a time so a batch of large references doesn't buffer all raw files at once.
	let images: Map<string, string> | undefined;
	async function resolve(source: string): Promise<string> {
		const cached = images?.get(source);
		if (cached) return cached;
		const url = await resolveImage(source, cwd);
		(images ??= new Map()).set(source, url);
		return url;
	}
	if (params.image !== undefined) request.imageUrl = await resolve(params.image);
	if (params.last_frame !== undefined) request.lastFrameUrl = await resolve(params.last_frame);
	if (params.reference_images) {
		request.referenceImageUrls = [];
		for (const source of params.reference_images) request.referenceImageUrls.push(await resolve(source));
	}
	if (params.keyframes) {
		request.keyframes = [];
		for (const frame of params.keyframes) {
			request.keyframes.push({ imageUrl: await resolve(frame.image), timestampS: frame.timestamp_s });
		}
	}
	return request;
}

async function resolveCredentials(
	ctx: ExtensionContext,
	signal: AbortSignal | undefined,
): Promise<XaiCredentials | undefined> {
	for (const provider of XAI_PROVIDERS) {
		const key = await ctx.modelRegistry.getApiKeyForProvider(provider, undefined, { signal });
		if (!key) continue;
		const baseUrl = ctx.modelRegistry.getProviderBaseUrl(provider) ?? DEFAULT_XAI_BASE_URL;
		// Official xAI OAuth tokens must not leave api.x.ai.
		if (provider === "xai-oauth" && new URL(baseUrl).origin !== new URL(DEFAULT_XAI_BASE_URL).origin) continue;
		return {
			provider,
			baseUrl,
			async getKey(rejected) {
				const next = await ctx.modelRegistry.getApiKeyForProvider(provider, undefined, {
					signal,
					...(rejected !== undefined && { forceRefresh: true }),
				});
				return next ?? rejected ?? key;
			},
		};
	}
	return undefined;
}

export default function xaiVideoExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "xai_generate_video",
		label: "xAI Video",
		description: DESCRIPTION,
		parameters: videoParameters(pi.typebox.Type),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			let outputPath: string | undefined;
			if (params.output_path !== undefined) {
				if (params.output_path.trim() === "" || params.output_path.endsWith("/")) {
					return textResult("output_path must name a file, not a directory. Nothing was submitted.", {}, true);
				}
				outputPath = expandPath(params.output_path, ctx.cwd);
				const existing = await fs.stat(outputPath).catch(() => undefined);
				if (existing?.isDirectory()) {
					return textResult(
						`output_path ${displayPath(outputPath, ctx.cwd)} is a directory. Nothing was submitted.`,
						{},
						true,
					);
				}
			}

			let request: VideoRequest;
			try {
				request = await prepareRequest(params, ctx.cwd);
			} catch (error) {
				return textResult(`${(error as Error).message}. Nothing was submitted.`, {}, true);
			}
			const { model } = request;

			const credentials = await resolveCredentials(ctx, signal);
			if (!credentials) {
				return textResult(
					"No xAI credentials are configured in omp (a `xai-video` provider in models.yml, a `xai` API key, or an `xai-oauth` login). Nothing was submitted.",
					{},
					true,
				);
			}

			const startedAt = Date.now();
			const progress = (text: string, details: VideoToolDetails) => onUpdate?.(textResult(text, details));
			const outcome = await generateXaiVideo(
				credentials,
				request,
				{
					signal,
					onSubmitted: jobId => progress(`xAI job ${jobId} submitted; generating…`, { jobId, model }),
					onProgress: (jobId, status, elapsedMs) =>
						progress(`xAI job ${jobId}: ${sanitizeMessage(status)} (${Math.round(elapsedMs / 1000)}s)`, {
							jobId,
							model,
						}),
				},
			);
			const base: VideoToolDetails = { provider: credentials.provider, model };

			if (outcome.kind === "not-submitted") {
				return textResult(`${outcome.message} No job was created.`, base, true);
			}
			const cost = outcome.costUsd === undefined ? "" : ` Cost: $${outcome.costUsd.toFixed(4)}.`;
			if (outcome.kind === "job-failed") {
				const recovery = outcome.videoUrl ? ` The video is still downloadable at ${outcome.videoUrl}` : "";
				return textResult(
					`xAI job ${outcome.jobId} did not produce a saved video: ${outcome.message}${recovery}${cost} It was not resubmitted, to avoid a second charge.`,
					{ ...base, jobId: outcome.jobId, videoUrl: outcome.videoUrl, costUsd: outcome.costUsd },
					true,
				);
			}

			const target = outputPath ?? path.join(ctx.cwd, `xai-video-${outcome.jobId.replace(/[^\w.-]/g, "_")}.mp4`);
			const shown = displayPath(target, ctx.cwd);
			const details: VideoToolDetails = {
				...base,
				jobId: outcome.jobId,
				videoUrl: outcome.videoUrl,
				costUsd: outcome.costUsd,
			};
			try {
				await Bun.write(target, outcome.video);
			} catch (error) {
				const reason = sanitizeMessage(String(error)).replaceAll(os.homedir(), "~");
				return textResult(
					`xAI job ${outcome.jobId} finished but writing ${shown} failed (${reason}). The video is still downloadable at ${outcome.videoUrl}${cost}`,
					details,
					true,
				);
			}
			const seconds = Math.round((Date.now() - startedAt) / 1000);
			const megabytes = (outcome.video.byteLength / 1_048_576).toFixed(1);
			return textResult(
				`Generated video with ${credentials.provider}/${model} (job ${outcome.jobId}) in ${seconds}s. Saved to ${shown} (${megabytes} MB, ${outcome.contentType}).${cost}`,
				{ ...details, path: target, bytes: outcome.video.byteLength },
			);
		},
	});
}
