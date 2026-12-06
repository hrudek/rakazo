import { isRealtimeHandoffClientNonce } from "@rakazo/core";
import type { RunContext } from "../assembly/run-context.js";

/**
 * Approval-free tools that start work outside the run: a helper, a bot, a routine. In a handoff
 * run they ask too, or the work they start would act without anyone approving it.
 */
export const REALTIME_HANDOFF_ASKS_TOOLS: ReadonlySet<string> = new Set([
  "run_subagent",
  "spawn_bot",
  "schedule_create",
  "schedule_update",
]);

/** Helpers are one level deep and their results one more; this leaves room and stays bounded. */
const MAX_DELEGATION_DEPTH = 5;

/**
 * Whether a realtime call's model handed this run, or the run it was delegated from, any of its
 * text: as the message that started it, as steering it took while working, or as the answer to
 * one of its cards. Once true it stays true for the run, so later steps cannot shed the handoff's
 * forced approval.
 */
export async function runTookRealtimeHandoff(ctx: RunContext): Promise<boolean> {
  if (ctx.state.realtimeHandoff) return true;
  let took = isRealtimeHandoffClientNonce(ctx.source.callClientNonce);
  const runIds = [ctx.runId];
  let delegatedFrom = ctx.run.delegatedFromRunId;
  // A helper, or the run that reads its result, inherits where its work came from.
  while (!took && delegatedFrom && runIds.length <= MAX_DELEGATION_DEPTH) {
    if (runIds.includes(delegatedFrom)) break;
    runIds.push(delegatedFrom);
    const origin = await ctx.deps.prisma.run.findFirst({
      where: { id: delegatedFrom, spaceId: ctx.run.spaceId },
      select: { delegatedFromRunId: true, sourceMessage: { select: { clientNonce: true } } },
    });
    took = isRealtimeHandoffClientNonce(origin?.sourceMessage?.clientNonce);
    delegatedFrom = origin?.delegatedFromRunId ?? null;
  }
  if (!took) {
    // Answers and direct steering are stored with the run's id; held steering is claimed by it.
    const messages = await ctx.deps.prisma.message.findMany({
      where: {
        clientNonce: { startsWith: "call:", contains: ":handoff-" },
        OR: [{ runId: { in: runIds } }, { steeringMessages: { some: { runId: { in: runIds } } } }],
      },
      select: { clientNonce: true },
      take: 20,
    });
    took = messages.some(({ clientNonce }) => isRealtimeHandoffClientNonce(clientNonce));
  }
  if (took) ctx.state.realtimeHandoff = true;
  return took;
}
