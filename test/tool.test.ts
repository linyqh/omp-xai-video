import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as typebox from "@oh-my-pi/omptype/typebox";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import xaiVideoExtension from "../index";

const BASE = "grok-imagine-video";
const PRO = "grok-imagine-video-1.5";
const LITE = "grok-imagine-video-1.5-lite";
const IMAGE = "https://example.org/first.png";
const LAST = "https://example.org/end.png";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const DATA = `data:image/png;base64,${PNG}`;
const prompt = "Ride along the coast";
const references = (count: number) => Array.from({ length: count }, (_, i) => `https://example.org/ref${i}.png`);
const frame = (timestamp_s: number) => ({ image: IMAGE, timestamp_s });

let tool: ToolDefinition;
xaiVideoExtension({
	typebox,
	registerTool(definition: ToolDefinition) {
		tool = definition;
	},
} as ExtensionAPI);

function parse(input: Record<string, unknown>) {
	const schema = tool.parameters as typebox.TTyped<unknown>;
	return schema.safeParse({ prompt, ...input });
}

// Intercept at the HTTP boundary, after schema validation, file loading and provider selection.
async function invoke(input: Record<string, unknown>, cwd = import.meta.dir) {
	const parsed = parse(input);
	if (!parsed.success) return { bodies: [], message: parsed.error.message };
	using relay = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ error: "relay declined" }, { status: 400 }));
	const ctx = {
		cwd,
		modelRegistry: {
			getApiKeyForProvider: async (provider: string) => provider === "xai-video" ? "test-key" : undefined,
			getProviderBaseUrl: () => "https://relay.invalid/v1",
		},
	} as unknown as ExtensionContext;
	const result = await tool.execute("test", parsed.data, undefined, undefined, ctx);
	const bodies = relay.mock.calls.map(([url, init]) => {
		expect(url).toBe("https://relay.invalid/v1/videos/generations");
		expect(init?.method).toBe("POST");
		expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
		return JSON.parse(String(init?.body));
	});
	const first = result.content[0];
	if (first.type !== "text") throw new Error("Expected an actionable tool response");
	return { bodies, message: first.text };
}

describe("xai_generate_video", () => {
	test("keeps simple requests free of reference fields and honors explicit models", async () => {
		expect((await invoke({})).bodies).toEqual([{ model: BASE, prompt }]);
		expect((await invoke({ image: IMAGE, duration: 1, aspect_ratio: "3:2" })).bodies).toEqual([
			{ model: BASE, prompt, image: { url: IMAGE }, duration: 1, aspect_ratio: "3:2" },
		]);
		expect((await invoke({ image: IMAGE, resolution: "1080p" })).bodies).toEqual([
			{ model: PRO, prompt, image: { url: IMAGE }, resolution: "1080p" },
		]);
		expect((await invoke({ resolution: "1080p" })).bodies).toEqual([{ model: PRO, prompt, resolution: "1080p" }]);
		expect((await invoke({ model: "relay-alias", last_frame: LAST })).bodies).toEqual([
			{ model: "relay-alias", prompt, last_frame: { url: LAST } },
		]);
	});

	test("combines pinned frames, ordered references and local files without resubmitting on rejection", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "xai-frames-"));
		try {
			await Bun.write(join(cwd, "coast.png"), Buffer.from(PNG, "base64"));
			const description = "From <IMAGE_0> through <IMAGE_1> on the bike in <IMAGE_2>";
			const result = await invoke({
				prompt: description,
				image: IMAGE,
				last_frame: "coast.png",
				reference_images: ["coast.png", LAST, DATA],
				keyframes: [{ image: "coast.png", timestamp_s: 2.25 }, frame(4)],
				duration: 6,
				resolution: "720p",
			}, cwd);
			expect(result.bodies).toEqual([{
				model: PRO,
				prompt: description,
				image: { url: IMAGE },
				last_frame: { url: DATA },
				reference_images: [{ url: DATA }, { url: LAST }, { url: DATA }],
				keyframes: [
					{ image: { url: DATA }, timestamp_s: 2.25 },
					{ image: { url: IMAGE }, timestamp_s: 4 },
				],
				duration: 6,
				resolution: "720p",
			}]);
			expect(result.message).toContain("relay declined");
		} finally {
			await rm(cwd, { recursive: true });
		}
	});

	test("supports just the ending, distinct endpoints, or identical loop endpoints", async () => {
		for (const image of [undefined, IMAGE, LAST]) {
			const result = await invoke({ ...(image && { image }), last_frame: LAST });
			expect(result.bodies).toEqual([{
				model: PRO, prompt, ...(image && { image: { url: image } }), last_frame: { url: LAST },
			}]);
		}
	});

	test("uses the full reference limit on 1.5 and the smaller limit on explicit base", async () => {
		for (const [model, count, duration] of [[PRO, 14, 15], [BASE, 7, 10]] as const) {
			const refs = references(count);
			const input = { duration, reference_images: refs, ...(model === BASE && { model }) };
			expect((await invoke(input)).bodies).toEqual([{
				model, prompt, duration, reference_images: refs.map(url => ({ url })),
			}]);
		}
	});

	test("four interior frames select 1.5 without forcing endpoint images or rounding user times", async () => {
		const times = [0.5, 1.25, 2, 7.5];
		expect((await invoke({ keyframes: times.map(frame) })).bodies).toEqual([{
			model: PRO, prompt, keyframes: times.map(timestamp_s => ({ image: { url: IMAGE }, timestamp_s })),
		}]);
	});

	test("rejects invalid counts, durations, field types and resolutions at the tool boundary", () => {
		for (const input of [
			{ reference_images: [] }, { reference_images: references(15) }, { reference_images: [IMAGE, ""] },
			{ keyframes: [] }, { keyframes: [1, 2, 3, 4, 5].map(frame) }, { keyframes: [{ image: IMAGE }] },
			{ keyframes: [frame(0)] }, { keyframes: [frame(-1)] }, { last_frame: "" },
			{ duration: 0 }, { duration: 16 }, { duration: 2.5 }, { resolution: "4k" },
		]) {
			expect(parse(input).success, JSON.stringify(input)).toBe(false);
		}
	});

	test("blocks incompatible models, conflicting times and invalid images before submitting", async () => {
		const cases: [Record<string, unknown>, string][] = [
			[{ model: BASE, reference_images: references(8) }, "7 references"],
			[{ model: BASE, reference_images: [IMAGE], duration: 11 }, "10 seconds"],
			[{ model: BASE, image: IMAGE, reference_images: [LAST] }, PRO],
			[{ model: BASE, last_frame: LAST }, PRO],
			[{ model: BASE, keyframes: [frame(1)] }, PRO],
			[{ model: LITE, reference_images: [IMAGE] }, PRO],
			[{ model: BASE, resolution: "1080p" }, "720p"],
			[{ resolution: "1080p", reference_images: [IMAGE] }, "720p"],
			[{ resolution: "1080p", last_frame: LAST }, "720p"],
			[{ resolution: "1080p", keyframes: [frame(1)] }, "720p"],
			[{ keyframes: [frame(8)] }, "between 0 and 8"],
			[{ keyframes: [frame(3.5)], duration: 3 }, "between 0 and 3"],
			[{ keyframes: [frame(1), frame(1.1)] }, "1/3-second"],
			[{ image: IMAGE, keyframes: [frame(0.1)] }, "1/3-second"],
			[{ last_frame: LAST, keyframes: [frame(7.9)] }, "1/3-second"],
			[{ reference_images: [IMAGE, "missing.png"] }, "cannot read image"],
			[{ last_frame: "tool.test.ts" }, "not a PNG"],
			[{ keyframes: [{ image: "data:image/gif;base64,AAAA", timestamp_s: 1 }] }, "base64 PNG"],
			[{ prompt: "  " }, "prompt"],
		];
		for (const [args, reason] of cases) {
			const result = await invoke(args);
			expect(result.bodies, JSON.stringify(args)).toEqual([]);
			expect(result.message).toContain(reason);
			expect(result.message).toContain("Nothing was submitted");
		}
	});
});
