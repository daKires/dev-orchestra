// G3: caixa de instrucoes e pausa por slice, em arquivos no RUNS_DIR (mesmo padrao do <runId>.cancel).
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export type ErroAcao = { status: number; erro: string };
export type OpcoesEspera = {
  pausada: () => boolean; tetoMs: number; agora?: () => number; dormir?: (ms: number) => Promise<void>; signal?: AbortSignal;
};

export function arquivoInstrucao(dir: string, id: string): string { return path.join(dir, id + ".instrucao.jsonl"); }
export function arquivoPausa(dir: string, id: string): string { return path.join(dir, id + ".pausa"); }

export function gravarInstrucao(dir: string, id: string, slice: number, texto: string): void {
  appendFileSync(arquivoInstrucao(dir, id), JSON.stringify({ slice, texto, ts: Date.now() }) + "\n");
}

export function tomarInstrucoes(dir: string, id: string, slice: number): string[] {
  const arq = arquivoInstrucao(dir, id);
  if (!existsSync(arq)) return [];
  const linhas = readFileSync(arq, "utf8").split("\n").filter((l) => l.trim() !== "");
  const minhas: string[] = [];
  const outras: string[] = [];
  for (const linha of linhas) {
    let obj: any;
    try { obj = JSON.parse(linha); } catch { continue; } // linha corrompida: descarta
    if (obj && obj.slice === slice) minhas.push(obj.texto);
    else outras.push(linha);
  }
  if (outras.length === 0) rmSync(arq, { force: true }); // nada sobrou: apaga o arquivo
  else writeFileSync(arq, outras.join("\n") + "\n");
  return minhas;
}

function lerPausadas(arq: string): Set<number> {
  const out = new Set<number>();
  if (!existsSync(arq)) return out;
  for (const tok of readFileSync(arq, "utf8").split(/\s+/)) {
    const n = Number(tok);
    if (Number.isInteger(n) && n >= 1) out.add(n);
  }
  return out;
}

export function pausarSlice(dir: string, id: string, slice: number): void {
  const arq = arquivoPausa(dir, id);
  const s = lerPausadas(arq);
  s.add(slice);
  writeFileSync(arq, [...s].sort((a, b) => a - b).join("\n"));
}

export function retomarSlice(dir: string, id: string, slice: number, texto?: string): void {
  const arq = arquivoPausa(dir, id);
  if (existsSync(arq)) {
    const s = lerPausadas(arq);
    s.delete(slice);
    if (s.size === 0) rmSync(arq, { force: true });
    else writeFileSync(arq, [...s].sort((a, b) => a - b).join("\n"));
  }
  if (texto?.trim()) gravarInstrucao(dir, id, slice, texto);
}

export function pausada(dir: string, id: string, slice: number): boolean {
  return lerPausadas(arquivoPausa(dir, id)).has(slice);
}

export function validarAcaoSlice(evs: any[] | null, slice: number, cancelado: boolean): ErroAcao | null {
  if (!evs) return { status: 404, erro: "run desconhecida" };
  if (cancelado || evs.some((e) => e.t === "painel")) return { status: 409, erro: "a run já terminou" };
  const total = evs.find((e) => e.t === "run")?.total;
  if (slice < 1 || slice > total) {
    return { status: 409, erro: `slice S${slice} não está rodando (reparo do gate ou inexistente)` };
  }
  // Ultimo evento de slice com esse idx define o status atual (default: fila).
  let status = "fila";
  for (const e of evs) if (e.t === "slice" && e.idx === slice) status = e.status;
  if (status !== "rodando") return { status: 409, erro: `slice S${slice} não está rodando (${status})` };
  return null;
}

export function validarTexto(texto: unknown, obrigatorio: boolean): string | null {
  if (texto === undefined || texto === null) return obrigatorio ? "instrução vazia" : null;
  if (typeof texto !== "string") return "instrução inválida";
  if (texto.trim() === "") return obrigatorio ? "instrução vazia" : null;
  if (texto.length > 4000) return "instrução acima de 4000 caracteres";
  return null;
}

export async function esperarRetomada(o: OpcoesEspera): Promise<"retomada" | "teto"> {
  const agora = o.agora ?? Date.now;
  const dormir = o.dormir ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const inicio = agora();
  while (o.pausada()) {
    if (o.signal?.aborted) throw new Error("cancelado");
    if (agora() - inicio >= o.tetoMs) return "teto";
    await dormir(1000);
    if (o.signal?.aborted) throw new Error("cancelado"); // checa de novo apos dormir
  }
  return "retomada";
}

export function estaPausada(evs: any[]): boolean {
  const pausadas = new Set<number>();
  for (const e of evs) {
    if (e.t !== "pausa") continue;
    const idx = Number.isInteger(e.slice) ? e.slice : 0;
    if (e.estado === "pausada") pausadas.add(idx);
    else pausadas.delete(idx);
  }
  return pausadas.size > 0;
}
