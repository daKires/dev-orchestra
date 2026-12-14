// Spec de eficiencia (CA-6, CA-7, CA-9): ondas paralelas DAG, isolamento de escrita, falha/abort em onda,
// pausa multi-slice, retomada DAG e skill orchestra atualizada.
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, readFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  planejarOndas, validarPlano, construir, acharRunMorta, type Tarefa,
} from "../dist/swarm.js";
import { pausarSlice, retomarSlice, pausada, estaPausada, arquivoPausa } from "../dist/instrucoes.js";

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("planejarOndas agrupa alvos disjuntos, serializa colisoes/barreiras e respeita depende_de (CA-6)", () => {
  const plano: Tarefa[] = [
    { tarefa: "S1", arquivos_alvo: ["src/a.ts"], descricao: "" },
    { tarefa: "S2", arquivos_alvo: ["src/b.ts"], descricao: "" },
    { tarefa: "S3", arquivos_alvo: ["src/a.ts"], descricao: "" }, // colide com S1
    { tarefa: "S4", arquivos_alvo: ["src/c.ts"], descricao: "", depende_de: [2] }, // depende de S2
  ];
  assert.deepEqual(planejarOndas(plano), [[1, 2], [3, 4]]);

  const comBarreira: Tarefa[] = [
    { tarefa: "S1", arquivos_alvo: ["a.ts"], descricao: "" },
    { tarefa: "S2", arquivos_alvo: [], descricao: "" }, // barreira serial
    { tarefa: "S3", arquivos_alvo: ["b.ts"], descricao: "" },
    { tarefa: "S4", arquivos_alvo: ["c.ts"], descricao: "" },
  ];
  assert.deepEqual(planejarOndas(comBarreira), [[1], [2], [3, 4]]);
});

test("validarPlano recusa indice fora do intervalo, auto-dependencia e ciclo (CA-6)", () => {
  assert.throws(() => validarPlano([{ tarefa: "A", arquivos_alvo: ["a.ts"], descricao: "", depende_de: [1] }]), /invalido/);
  assert.throws(() => validarPlano([{ tarefa: "A", arquivos_alvo: ["a.ts"], descricao: "", depende_de: [5] }]), /invalido/);
  assert.throws(() => validarPlano([
    { tarefa: "A", arquivos_alvo: ["a.ts"], descricao: "", depende_de: [2] },
    { tarefa: "B", arquivos_alvo: ["b.ts"], descricao: "", depende_de: [1] },
  ]), /ciclo/);
});

test("construir roda onda paralela concorrentemente e isola escrita fora dos arquivos_alvo (CA-6, CA-7)", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "onda-par-"));
  const plano: Tarefa[] = [
    { tarefa: "S1", arquivos_alvo: ["a.ts"], descricao: "" },
    { tarefa: "S2", arquivos_alvo: ["b.ts"], descricao: "" },
    { tarefa: "S3", arquivos_alvo: ["c.ts"], descricao: "", depende_de: [1, 2] },
  ];

  let ativos = 0;
  let maxAtivos = 0;
  const recusados: string[] = [];
  const ordemInicio: string[] = [];

  const fn = async (_sys: string, messages: any[]) => {
    const first = String(messages[0].content);
    const qual = first.includes("Tarefa: S1") ? "S1" : first.includes("Tarefa: S2") ? "S2" : "S3";
    if (messages.length === 1) {
      ordemInicio.push(qual);
      ativos++;
      maxAtivos = Math.max(maxAtivos, ativos);
      await new Promise((r) => setTimeout(r, 60));
      ativos--;
      if (qual === "S1") {
        // S1 tenta invadir arquivo fora do alvo (outro.ts) e criar seu alvo (a.ts) + teste novo exclusivo
        return {
          blocos: [
            { type: "tool_use", id: "x1", name: "escrever_arquivo", input: { caminho: "outro.ts", conteudo: "nope\n" } },
            { type: "tool_use", id: "x2", name: "escrever_arquivo", input: { caminho: "a.ts", conteudo: "export const a = 1;\n" } },
            { type: "tool_use", id: "x3", name: "escrever_arquivo", input: { caminho: "extra.test.ts", conteudo: "// ok\n" } },
          ],
          stop: "tool_use",
        };
      }
      const arq = qual === "S2" ? "b.ts" : "c.ts";
      return { blocos: [{ type: "tool_use", id: "w" + qual, name: "escrever_arquivo", input: { caminho: arq, conteudo: `export const ${qual} = 1;\n` } }], stop: "tool_use" };
    }
    const last = messages[messages.length - 1];
    if (Array.isArray(last?.content)) {
      for (const b of last.content) if (String(b.content).startsWith("RECUSADO")) recusados.push(String(b.content));
    }
    return { blocos: [{ type: "text", text: "ok" }], stop: "end_turn" };
  };

  const r = await construir(base, "f", plano, () => {}, [], undefined, fn as any);
  assert.equal(r.rejeitados.length, 0);
  assert.equal(maxAtivos, 2, "S1 e S2 rodaram em paralelo");
  assert.equal(ordemInicio[2], "S3", "S3 so rodou na onda 2 apos S1 e S2");
  assert.ok(recusados.some((m) => m.includes("fora dos arquivos_alvo")), "escrita fora do alvo em onda paralela recusada");
  assert.equal(existsSync(path.join(base, "outro.ts")), false);
  assert.equal(existsSync(path.join(base, "extra.test.ts")), true, "teste novo exclusivo permitido");
  assert.deepEqual(r.resultados.map((x) => x.tarefa), ["S1", "S2", "S3"]);
});

test("falha normal em onda paralela espera irma terminar e pula ondas seguintes; AmbienteError aborta irma (CA-7)", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "onda-err-"));
  const plano: Tarefa[] = [
    { tarefa: "S1", arquivos_alvo: ["a.ts"], descricao: "" },
    { tarefa: "S2", arquivos_alvo: ["b.ts"], descricao: "" },
    { tarefa: "S3", arquivos_alvo: ["c.ts"], descricao: "", depende_de: [1] },
  ];

  const evs: any[] = [];
  const fnNormal = async (_sys: string, messages: any[]) => {
    const first = String(messages[0].content);
    if (first.includes("Tarefa: S1")) {
      // S1 falha rapido (nenhum arquivo escrito)
      return { blocos: [{ type: "text", text: "desisti" }], stop: "end_turn" };
    }
    // S2 leva mais tempo mas termina com sucesso
    if (messages.length === 1) {
      await new Promise((r) => setTimeout(r, 80));
      return { blocos: [{ type: "tool_use", id: "b1", name: "escrever_arquivo", input: { caminho: "b.ts", conteudo: "export const b = 2;\n" } }], stop: "tool_use" };
    }
    return { blocos: [{ type: "text", text: "ok" }], stop: "end_turn" };
  };

  const r1 = await construir(base, "f", plano, (e) => evs.push(e), [], undefined, fnNormal as any);
  assert.equal(r1.rejeitados.length, 1);
  assert.equal(r1.resultados.find((x) => x.tarefa === "S2")?.ok, true, "irma S2 terminou ok mesmo com S1 falhando");
  assert.ok(evs.some((e) => e.t === "slice" && e.idx === 3 && e.status === "pulada"), "onda 2 (S3) pulada");

  // Agora AmbienteError em S1 aborta irma S2 em voo
  let s2Abortada = false;
  const fnAmb = async (_sys: string, messages: any[], _tools: any, opts: any) => {
    const first = String(messages[0].content);
    if (first.includes("Tarefa: S1")) {
      return { blocos: [{ type: "tool_use", id: "e1", name: "rodar_comando", input: { comando: "nao-existe-xyz" } }], stop: "tool_use" };
    }
    return new Promise((_ok, falha) => {
      opts.signal.addEventListener("abort", () => { s2Abortada = true; falha(new Error("aborted")); });
    });
  };
  const r2 = await construir(base, "f", plano, () => {}, ["nao-existe-xyz"], undefined, fnAmb as any);
  assert.ok(r2.ambiente, "retornou AmbienteError");
  assert.equal(s2Abortada, true, "irma S2 abortada imediatamente em AmbienteError");
});

test("pausa multi-slice e acharRunMorta DAG funcionam para slices paralelas (CA-7)", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pausa-multi-"));
  pausarSlice(dir, "r1", 1);
  pausarSlice(dir, "r1", 2);
  assert.equal(pausada(dir, "r1", 1), true);
  assert.equal(pausada(dir, "r1", 2), true);
  retomarSlice(dir, "r1", 1);
  assert.equal(pausada(dir, "r1", 1), false);
  assert.equal(pausada(dir, "r1", 2), true, "S2 permanece pausada");
  assert.equal(existsSync(arquivoPausa(dir, "r1")), true);
  retomarSlice(dir, "r1", 2);
  assert.equal(existsSync(arquivoPausa(dir, "r1")), false);

  assert.equal(estaPausada([
    { t: "pausa", slice: 1, estado: "pausada" },
    { t: "pausa", slice: 2, estado: "pausada" },
    { t: "pausa", slice: 1, estado: "retomada" },
  ]), true, "S2 continua pausada");
  assert.equal(estaPausada([
    { t: "pausa", slice: 1, estado: "pausada" },
    { t: "pausa", slice: 2, estado: "pausada" },
    { t: "pausa", slice: 1, estado: "retomada" },
    { t: "pausa", slice: 2, estado: "retomada" },
  ]), false);

  // Retomada DAG: S1 e S2 paralelas; S2 terminou ok, S1 morreu rodando -> retoma pulando S2
  const planoDag: Tarefa[] = [
    { tarefa: "A", arquivos_alvo: ["a.ts"], descricao: "" },
    { tarefa: "B", arquivos_alvo: ["b.ts"], descricao: "" },
    { tarefa: "C", arquivos_alvo: ["c.ts"], descricao: "", depende_de: [1, 2] },
  ];
  const runs = new Map([["m1", [
    { t: "run", feature: "f", cwd: "D:/proj", total: 3, pid: 999999, ts: 1000 },
    { t: "slice", idx: 1, total: 3, tarefa: "A", status: "rodando" },
    { t: "slice", idx: 2, total: 3, tarefa: "B", status: "ok" },
    { t: "slice", idx: 3, total: 3, tarefa: "C", status: "ok" }, // C depende de A (nao-ok), nao pode pular
  ] as any[]]]);
  assert.deepEqual(acharRunMorta(runs, "D:/proj", "f", planoDag, () => false), { de: "m1", slices: [2] });
});

test("skill orchestra documenta ondas paralelas, depende_de e cache do doctor (CA-9)", () => {
  const txt = readFileSync(path.join(RAIZ, "setup", "skills", "orchestra", "SKILL.md"), "utf8");
  assert.match(txt, /depende_de/);
  assert.match(txt, /ONDAS PARALELAS/i);
  assert.match(txt, /cache/i);
});
