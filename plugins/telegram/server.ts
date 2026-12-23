import {
	type Context,
	defineFacet,
	obj,
	opt,
	type Reference,
	reportError,
	SessionId,
	sessionOf,
	sleep,
	str,
} from "@earendil-works/pi-roam/v1";
import { makeWorkspace, ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { Bot } from "grammy";
import { telegramPlugin } from "./plugin.ts";

const Bridge = telegramPlugin.local("bridge", { version: 1, params: {}, members: {} });
const Chat = telegramPlugin.document("chat", {
	version: 1,
	schema: obj({ user: str(), session: opt(SessionId) }),
	initial: () => ({ user: "" }),
	persist: true,
	checkpointWhen: () => true,
});

async function ask(control: Reference<typeof SessionControl>, text: string, id: number, ctx: Context) {
	// Answers carry the input's author, not its request ID.
	const author = { kind: "plugin", plugin: telegramPlugin.name, name: `Telegram #${id}` } as const;
	await control.send({ text, author, requestId: String(id) }, ctx);
	for (;;) {
		await sleep(1000, ctx);
		const { state, answers } = await control.answer({}, ctx);
		if (state === "working") continue;
		const [reply] = answers;
		const from = reply?.author;
		if (from?.kind === "plugin" && from.plugin === author.plugin && from.name === author.name) return reply.text;
		return "No reply. Check the Telegram session and model in Pi Roam.";
	}
}

export default defineFacet((host) => {
	const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_USER_ID: user } = process.env;
	if (!token?.trim() || !user || !/^[1-9]\d*$/.test(user)) {
		throw new Error("Telegram requires TELEGRAM_BOT_TOKEN and a numeric TELEGRAM_USER_ID in .env");
	}

	host.serve(Bridge, (_, self) => {
		const runtime = self.registry(ServerRuntime);
		const things = self.get(Things, {});
		const chat = self.document(Chat);

		async function sessionFor(user: string, ctx: Context) {
			if (chat.value.user === user && chat.value.session) return chat.value.session;
			const { workspace } = await makeWorkspace(
				things,
				SessionWorkspace,
				{
					workspace: await things.pi({}, ctx),
					name: "Telegram",
					input: { shared: false },
					by: { kind: "person", person: await things.owner({}, ctx) },
				},
				ctx,
			);
			const session = sessionOf(workspace);
			await self.tx(async (tx) => {
				Object.assign(await tx.draft(chat), { user, session });
			}, ctx);
			return session;
		}

		self.onLive(async (ctx) => {
			const bot = new Bot(token);
			bot.on("message:text", async (tg) => {
				if (tg.chat.type !== "private" || String(tg.from.id) !== user || !tg.message.text.trim()) return;
				const session = await sessionFor(user, ctx);
				const reply = await runtime.value.host.root(async (root) => {
					const control = await root.get(SessionControl, { session });
					return ask(control, tg.message.text, tg.message.message_id, root);
				}, ctx);
				const chars = Array.from(reply);
				for (let i = 0; i < chars.length; i += 4096) {
					await tg.reply(chars.slice(i, i + 4096).join(""));
				}
			});
			bot.catch(({ error }) => reportError("Telegram message", error));
			const stop = () => bot.stop().catch((error) => reportError("Telegram stop", error));
			ctx.abortSignal?.addEventListener("abort", stop);
			try {
				await bot.start({ allowed_updates: ["message"] });
			} finally {
				ctx.abortSignal?.removeEventListener("abort", stop);
			}
		});
		return {};
	});
});
