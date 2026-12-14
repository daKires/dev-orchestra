// Spec de eficiencia (CA-8): leitura incremental de JSONL no hub (rescan por byte offset) e estado de pausa em memoria no runs.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = mkdtempSync(path.join(os.tmpdir(), "hub-inc-"));
process.env.DEV_ORCHESTRA_RUNS_DIR = path.join(TMP, "runs");
mkdirSync(process.env.DEV_ORCHESTRA_RUNS_DIR, { recursive: true });
process.env.DEV_ORCHESTRA_PLANEJADORES_DIR = path.join(TMP, "plan");
process.env.DEV_ORCHESTRA_CANVAS_DIR = path.join(TMP, "canvas");
process.env.DEV_ORCHESTRA_AGENTES_DIR = path.join(TMP, "agentes");

const hub = await import("../dist/hub.js");
const runs = await import("../dist/runs.js");

test("lerDeltaJsonl le apenas os bytes novos e segura linha truncada ate completar (CA-8)", () => {
  const arq = path.join(TMP, "delta.jsonl");
  const l1 = JSON.stringify({ t: "log", texto: "um" }) + "\n";
  writeFileSync(arq, l1);
  const d1 = hub.lerDeltaJsonl(arq, 0, Buffer.byteLength(l1));
  assert.equal(d1.evs.length, 1);
  assert.equal(d1.bytesLidos, Buffer.byteLength(l1));

  // Linha 2 incompleta (sem \n e JSON cortado)
  const parcial = '{"t":"log","tex';
  appendFileSync(arq, parcial);
  const d2 = hub.lerDeltaJsonl(arq, d1.novoOffset, Buffer.byteLength(l1 + parcial));
  assert.equal(d2.evs.length, 0, "linha truncada nao e' descartada nem parseada pela metade");
  assert.equal(d2.novoOffset, d1.novoOffset, "offset aguarda linha completar");

  // Completa a linha 2
  const resto = 'to":"dois"}\n';
  appendFileSync(arq, resto);
  const d3 = hub.lerDeltaJsonl(arq, d2.novoOffset, Buffer.byteLength(l1 + parcial + resto));
  assert.equal(d3.evs.length, 1);
  assert.equal((d3.evs[0] as any).texto, "dois");
  assert.equal(d3.bytesLidos, Buffer.byteLength(parcial + resto), "leu apenas o delta novo");
});

test("rescan empurra deltas incrementais no SSE e emite drop quando arquivo e' truncado (CA-8)", () => {
  const runsDir = process.env.DEV_ORCHESTRA_RUNS_DIR!;
  const arq = path.join(runsDir, "r-inc.jsonl");
  writeFileSync(arq, JSON.stringify({ t: "run", feature: "f", cwd: "c", total: 1 }) + "\n");

  const recebidos: any[] = [];
  const fakeRes = { write: (s: string) => { if (s.startsWith("data: ")) recebidos.push(JSON.parse(s.slice(6))); } } as any;
  const cliente = { res: fakeRes, offsets: new Map<string, number>() };
  hub.clientes.add(cliente);
  try {
    hub.rescan();
    assert.equal(recebidos.filter((m) => m.swarm === "r-inc").length, 1);
    assert.equal(recebidos.some((m) => m.drop), false);

    // Append de 2 eventos: cliente recebe so os 2 novos, sem drop
    appendFileSync(arq, JSON.stringify({ t: "log", texto: "ev2" }) + "\n" + JSON.stringify({ t: "log", texto: "ev3" }) + "\n");
    hub.rescan();
    const daRun = recebidos.filter((m) => m.swarm === "r-inc");
    assert.equal(daRun.length, 3);
    assert.equal(daRun[1].ev.texto, "ev2");
    assert.equal(daRun[2].ev.texto, "ev3");
    assert.equal(daRun.some((m) => m.drop), false);

    // Truncamento do arquivo: emite drop e reenvia do zero
    writeFileSync(arq, JSON.stringify({ t: "log", texto: "reset" }) + "\n");
    hub.rescan();
    const ultimos = recebidos.filter((m) => m.swarm === "r-inc").slice(-2);
    assert.equal(ultimos[0].drop, true);
    assert.equal(ultimos[1].ev.texto, "reset");
  } finally {
    hub.clientes.delete(cliente);
  }
});

test("runs.ts rastreia pausa multi-slice em memoria sem leitura de disco (CA-8)", async () => {
  let soltar!: (s: string) => void;
  const id = runs.iniciar(() => new Promise<string>((ok) => { soltar = ok; }));
  const pref = id.slice(0, 8);
  assert.equal(runs.estaRunPausada(id), false);
  runs.atualizarPausa(id, 1, "pausada");
  runs.atualizarPausa(pref, 2, "pausada");
  assert.equal(runs.estaRunPausada(pref), true);
  runs.atualizarPausa(id, 1, "retomada");
  assert.equal(runs.estaRunPausada(id), true, "slice 2 segue pausada");
  runs.atualizarPausa(id, 2, "retomada");
  assert.equal(runs.estaRunPausada(id), false);
  soltar("OK");
  await runs.esperar(id, 500);
});
