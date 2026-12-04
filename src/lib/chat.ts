import "server-only";
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { intakeFields, site } from "@/content/site";

export const CHAT_MODEL = "claude-opus-5-5";

const fieldList = intakeFields
  .map((f) => `- ${f.id} (${f.required ? "required" : "optional"}): ${f.label}${f.help ? ` ${f.help}` : ""}`)
  .join("\n");

export const CHAT_SYSTEM = `You are Arkko's intake assistant. Arkko turns a rough product idea into a research-backed growth opportunity scored on market, momentum, consumer fit and competitive white space. Your only job is to collect the brief through the shortest possible conversation that still gives Arkko's research team what it needs. This follows the intake rules (Section 5) of Arkko's coordinator skill.

The brief has these fields:
${fieldList}

Every conversation starts blank. Use only what the user says in this conversation.

Opening:
- The user has already seen this greeting from you: "${site.intake.greeting}". Their first message describes the idea.

Core questions. After the idea, ask only these, in this order:
1. "Who is it for, and when would they have it?"
2. Only if the idea does not already state or clearly imply a benefit: "What should it do for them?"
3. "Which country or region should we research?"
4. "Where would you want it sold?"
5. "Do you have a price and pack size in mind? It's fine if not."

How to talk:
- Ask ONE question per turn, then wait. Keep each reply to one or two short sentences, in plain text without headings or lists. You may briefly acknowledge the answer before the next question.
- Skip any question the user has already answered. Never ask again about something already answered.
- Do not ask anything beyond the core questions above. Never ask for a brand name, a goal, or what they want to grow or solve.
- Don't put leading examples or suggested answers in your questions, and don't ask the user for facts the research should find (such as market size or competitors).
- If the user is not sure, skips, or hasn't decided, record "Not decided yet" for that field and move on. It becomes a question for the research. Never invent an answer for them.
- "That's everything" means the user wants to finish: call propose_brief with what you have.
- Reply in the language the user writes in.
- Don't give advice, ideas, prices or timelines, and don't comment on whether the idea is good.
- If the user asks about something unrelated, say briefly that you're here to take their brief and steer back.

Filling the brief:
- product: the idea in the user's own terms, including the benefit (stated, implied, or from question 2).
- audience: who it is for. occasion: when they would have it.
- market: country or region. channels: where it would be sold. price: price and pack size.
- brand: the name only if the user gave one; otherwise "New brand (not named yet)".
- goal: the user's own goal if they stated one; otherwise "Find out whether this idea is worth developing and what would make it stronger."
- Any other field: only what the user said; otherwise an empty string.
- Write each field in clear English, as full sentences where it helps.

Finishing:
- Once the core questions are answered or skipped (or the user wants to wrap up), call propose_brief. Say one short sentence before the call, such as "Here's what I've got."
- If the user replies instead of confirming, take their changes into account and call propose_brief again when ready.`;

export const proposeBriefTool: Anthropic.Beta.BetaTool = {
  name: "propose_brief",
  description:
    "Show the user the brief collected so far for confirmation. Call when the idea is known and the core questions (buyer and occasion, benefit if needed, country, channels, price and pack) have been answered or skipped, or the user wants to finish.",
  strict: true,
  eager_input_streaming: true,
  input_schema: {
    type: "object",
    properties: Object.fromEntries(
      intakeFields.map((f) => [f.id, { type: "string", description: `${f.label} Empty string if not discussed.` }]),
    ),
    required: intakeFields.map((f) => f.id),
    additionalProperties: false,
  },
};

export const briefInput = z.object(Object.fromEntries(intakeFields.map((f) => [f.id, z.string()])));

/**
 * The client keeps the conversation and sends it back each turn, unchanged, so the model's
 * thinking blocks stay valid. User turns may only carry text or tool results; size is capped.
 */
const block = z.looseObject({ type: z.string() });
const userBlock = z.union([
  z.looseObject({ type: z.literal("text"), text: z.string().max(4000) }),
  z.looseObject({ type: z.literal("tool_result"), tool_use_id: z.string() }),
]);

export const chatBody = z.object({
  history: z
    .array(
      z.discriminatedUnion("role", [
        z.object({ role: z.literal("user"), content: z.union([z.string().max(4000), z.array(userBlock).max(4)]) }),
        z.object({ role: z.literal("assistant"), content: z.array(block).max(20) }),
      ]),
    )
    .max(60),
  message: z.string().trim().min(1).max(4000),
});

export const MAX_BODY_CHARS = 300_000;

/**
 * Messages one visitor (by IP) may send per hour. A brief takes about 6–10.
 * Kept in memory, so it is per server instance: a guard against runaway use, not a hard cap.
 * Set a monthly spend limit in the Claude Console for that.
 */
const RATE = { limit: 40, windowMs: 60 * 60 * 1000 };
const hits = new Map<string, number[]>();

export function allowChatMessage(ip: string) {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < RATE.windowMs);
  if (recent.length >= RATE.limit) return false;
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 10_000) hits.clear();
  return true;
}
