import { describe, expect, test } from "bun:test";
import { contractVersion, fixture, shapes } from "./contract.ts";

describe("the copy of tracepatrol's contract", () => {
  test("is version 1", () => {
    expect(contractVersion()).toBe("1");
  });

  test("each signal is read as the names and attribute keys it sends", () => {
    const [span] = shapes(fixture("agent-claude"));
    expect(span).toMatchObject({ signal: "traces", name: "invoke_agent", kind: 3, severity: null });
    expect(span?.attributes).toContain("tracepatrol.usage.cost");
    expect(shapes(fixture("exception"))).toMatchObject([
      { signal: "logs", name: "gen_ai.client.invoke_agent.exception", severity: 13 },
    ]);
    const metrics = shapes(fixture("metrics"));
    expect(metrics.map((s) => s.name)).toContain("gen_ai.execute_tool.duration");
    expect(metrics.find((s) => s.name === "gen_ai.execute_tool.duration")?.attributes).toEqual([
      "gen_ai.agent.name",
      "gen_ai.operation.name",
      "gen_ai.tool.name",
    ]);
    expect(shapes(fixture("workflow"))[0]?.events).toEqual([
      {
        name: "patrol.selection",
        attributes: ["patrol.attempt", "patrol.selection.id", "patrol.selection.winner_slot"],
      },
    ]);
  });
});
