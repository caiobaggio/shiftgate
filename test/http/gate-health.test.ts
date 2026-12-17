import { describe, expect, it } from "vitest";
import { buildApp } from "../../apps/api/src/http/app.ts";
import { loadConfig } from "../../apps/api/src/config.ts";
import { openDatabase } from "../../apps/api/src/db/index.ts";
import { FakeCloud } from "../../apps/api/src/cloud/fake.ts";
import { MapHealth } from "../../apps/api/src/cloud/health.ts";
import { iso } from "../../apps/api/src/util.ts";
import type { Clock } from "../../apps/api/src/deps.ts";

const NOW = new Date("2026-10-19T22:00:00.000Z");
const ZONE = "America/Sao_Paulo";
const SLUG = "erp-ensaio";
const HOST = `${SLUG}.local`;
const HEALTH = `http://${HOST}/health`;

async function harness() {
  const config = loadConfig({
    ...process.env,
    NODE_ENV: "test",
    DEV_AUTH: "1",
    BOOTSTRAP_ADMIN_EMAIL: "admin@shiftgate.local",
    AWS_ADAPTER: "fake",
    CONTROL_PLANE_INSTANCE_ID: "i-0cccccccc0000000c",
    EDGE_SHARED_SECRETS: "edge-test-secret",
    SESSION_SECRET: "test-secret",
    PANEL_PUBLIC_ORIGIN: "http://localhost:5173",
    FAKE_HEALTH: "off",
  });
  config.devAuth = true;
  config.bootstrapAdminEmail = "admin@shiftgate.local";
  config.awsAdapter = "fake";
  config.controlPlaneInstanceId = "i-0cccccccc0000000c";
  config.edgeSecrets = ["edge-test-secret"];
  config.fakeHealthFollowsPower = false;
  config.tickMs = 0;
  const clock: Clock = { now: () => NOW, skewMs: () => 0 };
  const db = openDatabase(":memory:");
  const cloud = new FakeCloud(0);
  const health = new MapHealth();
  const app = await buildApp({ config, db, cloud, health, clock, ticker: false });
  const login = await app.inject({ method: "POST", url: "/api/session", payload: { email: "admin@shiftgate.local" } });
  const cookie = String(login.headers["set-cookie"]).split(";")[0];

  cloud.plantWorkload({
    instanceId: "i-0aaaaaaa000000001",
    region: "us-east-2",
    slug: SLUG,
    power: "running",
    publicIp: "203.0.113.10",
    systemd: ["nginx.service"],
  });
  const created = await app.inject({
    method: "POST",
    url: "/api/instances",
    headers: { cookie, "idempotency-key": "make-erp" },
    payload: {
      display_name: SLUG,
      slug: SLUG,
      aws_region: "us-east-2",
      aws_instance_id: "i-0aaaaaaa000000001",
      has_elastic_ip: true,
      origin_host: "203.0.113.20",
      idle_minutes: 20,
      hostnames: [{ hostname: HOST, health_url: HEALTH, wake_paths: [] }],
      schedules: [{ weekday: 1, start_local: "00:00", end_local: "00:00" }],
    },
  });
  expect(created.statusCode, created.body).toBe(201);
  return { app, db, health };
}

type H = Awaited<ReturnType<typeof harness>>;

// Instância no ar, no turno, com o último health bom há `sec` segundos.
function lastGood(h: H, sec: number) {
  const at = iso(new Date(NOW.getTime() - sec * 1000), ZONE);
  h.db.run("UPDATE instances SET phase = 'schedule_hold', power = 'running', healthy_at = ?, became_healthy_at = ? WHERE slug = ?", at, at, SLUG);
  h.db.run("UPDATE hostnames SET last_health_ok = 1, last_health_at = ? WHERE hostname = ?", at, HOST);
}

function postSaida(h: H, requestId: string) {
  return h.app.inject({
    method: "POST",
    url: "/internal/gate/admit",
    headers: { "x-shiftgate-edge": "edge-test-secret" },
    payload: { host: HOST, method: "POST", path: "/warehouse/stock-output", request_id: requestId },
  });
}

function hostHealth(h: H) {
  return h.db.get<{ last_health_ok: number; last_health_at: string }>(
    "SELECT last_health_ok, last_health_at FROM hostnames WHERE hostname = ?",
    HOST,
  )!;
}

describe("gate com /health lento", () => {
  it("health bom há 20 s e as sondas do tick e do admit falham: o POST passa", async () => {
    const h = await harness();
    lastGood(h, 20);
    const before = hostHealth(h);
    h.health.set(HEALTH, false);

    const response = await postSaida(h, "req-lento");
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().decision).toBe("proxy");
    // A falha isolada não apaga o health bom recente.
    expect(hostHealth(h)).toEqual(before);
    await h.app.close();
  });

  it("health bom há 90 s e as sondas falham: espera e o host cai", async () => {
    const h = await harness();
    lastGood(h, 90);
    h.health.set(HEALTH, false);

    const response = await postSaida(h, "req-velho");
    expect(response.json().decision).toBe("wait");
    expect(response.json().message).toBe("A instância já está no ar. Esperando o serviço responder.");
    const after = hostHealth(h);
    expect(after.last_health_ok).toBe(0);
    expect(new Date(after.last_health_at).getTime()).toBe(NOW.getTime());
    await h.app.close();
  });

  it("sonda boa renova o health", async () => {
    const h = await harness();
    lastGood(h, 90);
    h.health.set(HEALTH, true);

    const response = await postSaida(h, "req-bom");
    expect(response.json().decision).toBe("proxy");
    const after = hostHealth(h);
    expect(after.last_health_ok).toBe(1);
    expect(new Date(after.last_health_at).getTime()).toBe(NOW.getTime());
    await h.app.close();
  });
});
