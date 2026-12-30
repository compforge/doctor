import type { SessionView, Turn } from "@compforge/agent-observation";

export function fixtureSessionViews(traceId: string): SessionView[] {
  const turn: Turn = {
    kind: "turn", id: "turn", name: "turn",
    evidence: [{ source: "trace-node", id: "root" }],
    nodes: [{
      kind: "tool_call", id: "tool", name: "fixture-tool",
      started_at: "1970-01-01T00:00:01.001Z", finished_at: "1970-01-01T00:00:01.011Z",
      evidence: [{ source: "trace-node", id: "child" }],
    }],
  };
  return [{ schema_version: "agent-ledger/session@1", session: { source: "fixture", id: traceId }, nodes: [turn] }];
}
