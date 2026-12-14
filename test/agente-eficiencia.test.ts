// Spec de eficiencia (CA-3, CA-4, CA-5): DeepSeek V4.1 Flash 1214 (reasoning_effort max, tokensCache, custoUSD),
// historico imutavel + pre-injecao de arquivos_alvo + ler_arquivo com inicio/fim + buscar podado + parallel tool calling + diff em background.
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { resolverReasoningEffort } from "../dist/deepseek.js";
import { novoEstado, acumular, finalizar } from "../dist/openai.js";
import {
  agente, custoUSD, execFerramenta, executarLoteTools, montarContextoAlvos, type CtxAgente,
} from "../dist/swarm.js";

const pico = new Date(Date.UTC(2024, 0, 3, 2, 0, 0));
const fora = new Date(Date.UTC(2024, 0, 7, 12, 0, 0));

test("resolverReasoningEffort: max por padrao para DeepSeek V4.1, configuravel e seguro para outros modelos (CA-3)", () => {
  assert.equal(resolverReasoningEffort("deepseek-v4.1-flash"), "max");
  assert.equal(resolverReasoningEffort("deepseek-v4.1-flash-1214"), "max");
  assert.equal(resolverReasoningEffort("kimi-k3"), undefined);
  assert.equal(resolverReasoningEffort("deepseek-v4.1-flash", "low"), "low");
  assert.equal(resolverReasoningEffort("deepseek-v4.1-flash", "off"), undefined);
  assert.equal(resolverReasoningEffort("deepseek-v4.1-flash", "none"), undefined);
  assert.equal(resolverReasoningEffort("kimi-k3", "high"), "high");
});

test("openai acumular extrai cached_tokens e custoUSD aplica tarifa de cache read (CA-3)", () => {
  const est = novoEstado();
  acumular(est, { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] });
  acumular(est, {
    choices: [],
    usage: { prompt_tokens: 1_000_000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 900_000 } },
  });
  const fin = finalizar(est);
  assert.deepEqual(fin.usage, { in: 1_000_000, out: 0, cache: 900_000 });
  // Fora de pico: 100k sem cache ($0.015) + 900k com cache ($0.0027) = $0.0177
  const cFora = custoUSD(1_000_000, 0, fora, "deepseek", 900_000);
  assert.ok(Math.abs(cFora - 0.0177) < 1e-6, `esperava ~0.0177, veio ${cFora}`);
  // Pico: 2x (0.03 + 0.0054 = 0.0354)
  const cPico = custoUSD(1_000_000, 0, pico, "deepseek", 900_000);
  assert.ok(Math.abs(cPico - 0.0354) < 1e-6, `esperava ~0.0354, veio ${cPico}`);
  // Go segue 0
  assert.equal(custoUSD(1_000_000, 1_000_000, pico, "go", 500_000), 0);
});

test("turno 0 pre-injeta arquivos_alvo (ate 32 KB), preserva historico 100% imutavel e soma tokensCache (CA-3, CA-4)", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "ag-ctx-"));
  await fs.writeFile(path.join(base, "a.ts"), "export const A = 1;\n");
  await fs.writeFile(path.join(base, "grande.ts"), "x".repeat(30_000));

  const ctxTxt = await montarContextoAlvos(base, ["a.ts", "novo.ts", "grande.ts"]);
  assert.match(ctxTxt, /--- a\.ts ---\nexport const A = 1;/);
  assert.match(ctxTxt, /--- novo\.ts \(novo arquivo\) ---/);
  assert.match(ctxTxt, /--- grande\.ts \[arquivo existente: 30000 bytes/);

  const refs: unknown[] = [];
  const snapshotsTurnos: any[][] = [];
  let turno = 0;
  const grandeResult = "R".repeat(4000);
  await fs.writeFile(path.join(base, "leitura.txt"), grandeResult);

  const fn = async (sys: string, messages: any[]) => {
    assert.match(sys, /MESMO turno em paralelo/i);
    assert.match(sys, /nao chame ler_arquivo neles/i);
    refs.push(messages);
    snapshotsTurnos.push(JSON.parse(JSON.stringify(messages)));
    turno++;
    if (turno === 1) return { blocos: [{ type: "tool_use", id: "t1", name: "ler_arquivo", input: { caminho: "leitura.txt" } }], stop: "tool_use", usage: { in: 100, out: 10, cache: 0 } };
    if (turno === 2) return { blocos: [{ type: "tool_use", id: "t2", name: "listar", input: { caminho: "." } }], stop: "tool_use", usage: { in: 500, out: 10, cache: 400 } };
    if (turno === 3) return { blocos: [{ type: "tool_use", id: "t3", name: "escrever_arquivo", input: { caminho: "novo.ts", conteudo: "export const B = 2;\n" } }], stop: "tool_use", usage: { in: 600, out: 10, cache: 500 } };
    return { blocos: [{ type: "text", text: "pronto" }], stop: "end_turn", usage: { in: 700, out: 5, cache: 650 } };
  };

  const r = await agente(base, "feat", { tarefa: "t", arquivos_alvo: ["a.ts", "novo.ts"], descricao: "d" }, () => {}, 1, [], fn as any);
  assert.equal(r.ok, true);
  assert.equal(r.tokensCache, 1550);
  // Mesma referencia de array em todos os turnos (preserva WeakMap x-opencode-session)
  assert.ok(refs.every((ref) => ref === refs[0]), "mesma referencia do array messages");
  // Turno 0 ja tinha a.ts pre-injetado
  assert.match(String(snapshotsTurnos[0][0].content), /export const A = 1;/);
  // No turno 4, o tool_result de 4000 chars do turno 1 continua 100% intacto (preserva KV prefix cache)
  assert.equal(snapshotsTurnos[3][2].content[0].content, grandeResult);
});

test("ler_arquivo suporta inicio/fim 1-based e buscar poda node_modules (CA-4, CA-5)", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "ag-tools-"));
  await fs.writeFile(path.join(base, "linhas.txt"), "L1\nL2\nL3\nL4\nL5");
  await fs.mkdir(path.join(base, "node_modules", "pkg"), { recursive: true });
  await fs.writeFile(path.join(base, "node_modules", "pkg", "index.js"), "ALVO_SECRETO\n");
  await fs.mkdir(path.join(base, "src"), { recursive: true });
  await fs.writeFile(path.join(base, "src", "app.ts"), "const x = 'ALVO_SECRETO';\n");

  const ctx: CtxAgente = {
    base, escritos: new Set(), comandos: [], cmds: [], emit: () => {}, sliceIdx: 1, alvos: [], exes: new Set(),
    falhasCmd: 0, falhasAmbiente: 0, tokensIn: 0, tokensOut: 0, tocouNoTeste: 0, ultimaVerificacaoOk: null,
  };
  const trecho = await execFerramenta(ctx, "ler_arquivo", { caminho: "linhas.txt", inicio: 2, fim: 4 });
  assert.equal(trecho, "[linhas 2-4 de 5]\nL2\nL3\nL4");
  const cheio = await execFerramenta(ctx, "ler_arquivo", { caminho: "linhas.txt" });
  assert.equal(cheio, "L1\nL2\nL3\nL4\nL5");

  const busca = await execFerramenta(ctx, "buscar", { padrao: "ALVO_SECRETO" });
  assert.equal(busca, "src/app.ts:1: const x = 'ALVO_SECRETO';");
});

test("executarLoteTools paraleliza leituras e escritas em arquivos distintos, serializa mesmo arquivo e rodar_comando (CA-5)", async () => {
  const ctx: CtxAgente = {
    base: ".", escritos: new Set(), comandos: [], cmds: [], emit: () => {}, sliceIdx: 1, alvos: [], exes: new Set(),
    falhasCmd: 0, falhasAmbiente: 0, tokensIn: 0, tokensOut: 0, tocouNoTeste: 0, ultimaVerificacaoOk: null,
  };
  let ativos = 0;
  let maxLeitura = 0;
  let maxEscritaDistinta = 0;
  const log: string[] = [];
  const fakeExec = async (_c: CtxAgente, nome: string, input: any) => {
    ativos++;
    if (nome === "ler_arquivo") maxLeitura = Math.max(maxLeitura, ativos);
    if (nome === "editar_arquivo") maxEscritaDistinta = Math.max(maxEscritaDistinta, ativos);
    log.push("ini:" + (input.caminho ?? input.comando));
    await new Promise((r) => setTimeout(r, 40));
    log.push("fim:" + (input.caminho ?? input.comando));
    ativos--;
    return "ok:" + (input.caminho ?? input.comando);
  };

  const res = await executarLoteTools(ctx, [
    { id: "1", name: "ler_arquivo", input: { caminho: "a.ts" } },
    { id: "2", name: "ler_arquivo", input: { caminho: "b.ts" } },
    { id: "3", name: "editar_arquivo", input: { caminho: "a.ts" } },
    { id: "4", name: "editar_arquivo", input: { caminho: "b.ts" } },
    { id: "5", name: "editar_arquivo", input: { caminho: "a.ts" } }, // mesmo arquivo a.ts -> serializa apos lote anterior
    { id: "6", name: "rodar_comando", input: { comando: "npm test" } },
  ], fakeExec);

  assert.deepEqual(res.map((r) => r.tool_use_id), ["1", "2", "3", "4", "5", "6"], "ordem dos tool_result preservada");
  assert.equal(maxLeitura, 2, "2 leituras em paralelo");
  assert.equal(maxEscritaDistinta, 2, "2 escritas em arquivos distintos em paralelo");
  // A 2a edicao de a.ts so pode iniciar depois da 1a terminar
  assert.ok(log.indexOf("fim:a.ts") < log.lastIndexOf("ini:a.ts"), "edicoes no mesmo arquivo serializam");
  // rodar_comando so inicia depois que as edicoes anteriores terminaram
  assert.ok(log.lastIndexOf("fim:a.ts") < log.indexOf("ini:npm test"), "rodar_comando e' barreira");
});

test("diff em background e' garantidamente emitido antes de agente() finalizar (CA-5)", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "ag-diff-"));
  execFileSync("git", ["init", "-q"], { cwd: base });
  execFileSync("git", ["config", "user.email", "t@local"], { cwd: base });
  execFileSync("git", ["config", "user.name", "T"], { cwd: base });
  await fs.writeFile(path.join(base, "f.ts"), "export const x = 1;\n");
  execFileSync("git", ["add", "-A"], { cwd: base });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: base });

  const evs: any[] = [];
  let vez = 0;
  const fn = async () => {
    if (++vez === 1) {
      return { blocos: [{ type: "tool_use", id: "e1", name: "editar_arquivo", input: { caminho: "f.ts", antigo: "x = 1", novo: "x = 2" } }], stop: "tool_use" };
    }
    return { blocos: [{ type: "text", text: "ok" }], stop: "end_turn" };
  };
  const r = await agente(base, "f", { tarefa: "t", arquivos_alvo: ["f.ts"], descricao: "d" }, (e) => evs.push(e), 1, [], fn as any);
  assert.equal(r.ok, true);
  const diffEv = evs.find((e) => e.t === "diff" && e.arquivo === "f.ts");
  assert.ok(diffEv, "diff emitido antes do retorno do agente");
  assert.match(diffEv.patch, /\+export const x = 2;/);
});
