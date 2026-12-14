import { describe, expect, it } from "vitest";
import { decideAdmit } from "../../apps/api/src/domain/admit.ts";
import { office, NOW, snap } from "./fixture.ts";

const ago = (sec: number) => new Date(NOW.getTime() - sec * 1000);

function admitHold(healthyAt: Date | null, phaseChangedAt: Date) {
  return decideAdmit({
    snapshot: snap({ phase: "schedule_hold", power: "running", windows: office, startTimeoutSec: 180, healthyAt, phaseChangedAt }),
    method: "GET",
    path: "/",
    wakeAllowed: false,
    healthFresh: false,
    now: NOW,
    automaticStartsInLastHour: 0,
    allowStart: true,
  });
}

describe("no ar sem health", () => {
  it("o prazo conta do último health bom, não do poll", () => {
    const result = admitHold(ago(60), ago(3600));
    expect(result.decision).toBe("wait");
    expect(result.waitKind).toBe("health");
    expect(result.deadlineAt).toBe(new Date(ago(60).getTime() + 180_000).toISOString());
  });

  it("passado o prazo, a página para de girar e mostra a falha", () => {
    const result = admitHold(ago(600), ago(3600));
    expect(result.decision).toBe("failed");
    expect(result.code).toBe("health_timeout");
  });

  it("nunca saudável desde a entrada na fase também falha depois do prazo", () => {
    expect(admitHold(null, ago(600)).decision).toBe("failed");
    expect(admitHold(null, ago(30)).decision).toBe("wait");
  });
});
