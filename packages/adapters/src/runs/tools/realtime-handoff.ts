import { isRealtimeHandoffClientNonce } from "@rakazo/core";
import type { RunContext } from "../assembly/run-context.js";

/**
 * Whether a realtime call's model handed this run any of its text: as the message that started
 * it, as steering it took while working, or as the answer to one of its cards. Once true it stays
 * true for the run, so later steps cannot shed the handoff's forced approval.
 */
export async function runTookRealtimeHandoff(ctx: RunContext): Promise<boolean> {
  if (ctx.state.realtimeHandoff) return true;
  let took = isRealtimeHandoffClientNonce(ctx.source.callClientNonce);
  if (!took) {
    // Answers and direct steering are stored with the run's id; held steering is claimed by it.
    const messages = await ctx.deps.prisma.message.findMany({
      where: {
        clientNonce: { startsWith: "call:", contains: ":handoff-" },
        OR: [{ runId: ctx.runId }, { steeringMessages: { some: { runId: ctx.runId } } }],
      },
      select: { clientNonce: true },
      take: 20,
    });
    took = messages.some(({ clientNonce }) => isRealtimeHandoffClientNonce(clientNonce));
  }
  if (took) ctx.state.realtimeHandoff = true;
  return took;
}
