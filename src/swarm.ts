// O swarm Dev Orchestra: BASELINE -> AGENTES DeepSeek (serial, com ferramentas) -> GATE -> commit local.
// Quem planeja e o Claude; aqui chega o plano pronto (slices). Quem revisa/barra e o Claude (ver /orchestra).
import { mensagem as mensagemReal, CanceladoError, PROVEDOR_ID, type MensagemFn, type Ferramenta, type Msg } from "./deepseek.js";
import { type Evento, type Emitir } from "./ui.js";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { promises as fs, appendFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const pexec = promisify(execFile); // git
const MAX_TURNS = Number(process.env.DEV_ORCHESTRA_MAX_TURNS || "25");
const CMD_TIMEOUT = Number(process.env.DEV_ORCHESTRA_CMD_TIMEOUT_MS || "120000");
// O GATE tem timeout proprio (suite de teste pode passar de 2 min): separado do CMD_TIMEOUT dos agentes.
export const GATE_TIMEOUT = Number(process.env.DEV_ORCHESTRA_GATE_TIMEOUT_MS || String(15 * 60 * 1000));
// Concorrencia maxima para preflight paralelo e ondas de slices: evita contencao no Windows.
export const CONCORRENCIA = Math.max(
  1,
  Number(process.env.DEV_ORCHESTRA_CONCORRENCIA || "0") || Math.min(4, os.cpus().length),
);

export async function mapearConcorrente<T, R>(
  itens: T[], limite: number, fn: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(itens.length);
  if (itens.length === 0) return out;
  let prox = 0;
  const workers = Math.max(1, Math.min(limite, itens.length));
  await Promise.all(Array.from({ length: workers }, async () => {
    while (true) {
      const i = prox++;
      if (i >= itens.length) return;
      out[i] = await fn(itens[i], i);
    }
  }));
  return out;
}

// G3/S2: teto de tempo que uma slice pode ficar pausada antes de retomar sozinha.
export const PAUSA_MAX_MS = Number(process.env.DEV_ORCHESTRA_PAUSA_MAX_MS || 1800000);

// Caixa de instrucoes/pausa de UMA slice (implementada sobre os arquivos em RUNS_DIR, ver instrucoes.ts).
export type CaixaSlice = { tomar(): string[]; pausada(): boolean; esperar(): Promise<"retomada" | "teto"> };

export type Tarefa = { tarefa: string; arquivos_alvo: string[]; descricao: string; depende_de?: number[] };

// Override opcional vindo do planner (tool): allowlist e/ou gate explicitos.
export type Override = { cmds?: string[]; gate?: string[] };

// Script de servidor/watch (dev, start, serve, preview, watch, dev:web, test:watch...) nunca termina: no
// preflight estoura o timeout e vira ENV-FAILED. Fica fora do auto-detect; entra so por override.cmds.
// ponytail: so pelo nome do script; um "check": "vite" escapa (add olhar o corpo se aparecer).
export function ehServidor(nome: string): boolean {
  return /^(dev|start|serve|preview|watch)\b|\bwatch$/i.test(nome);
}

// Resolve COMANDOS/gate a partir do package.json do alvo (auto-detect), com override do planner e
// fallback pro env (DEV_ORCHESTRA_CMDS/DEV_ORCHESTRA_GATE). PURA -> testavel no selftest.
export function resolverDeScripts(
  scripts: Record<string, string> | null,
  override: Override | undefined,
  envCmds: string[],
  envGate: string[],
): { cmds: string[]; gate: string[]; origem: string } {
  let cmds: string[];
  let gate: string[];
  let origem: string;
  if (scripts) {
    cmds = Object.keys(scripts).filter((k) => !ehServidor(k)).map((k) => "npm run " + k);
    if (scripts.test) cmds.push("npm test");
    gate = [];
    if (scripts.typecheck) gate.push("npm run typecheck");
    if (scripts.test) gate.push("npm test");
    if (gate.length === 0 && scripts.build) gate.push("npm run build");
    origem = "package.json";
  } else {
    cmds = envCmds || [];
    gate = envGate || [];
    origem = envGate && envGate.length ? "env" : "nenhum";
  }
  // Precedencia final: override vence (cada um independente).
  const cmdsFinal = override?.cmds ?? cmds;
  const gateFinal = override?.gate ?? gate;
  return { cmds: cmdsFinal, gate: gateFinal, origem };
}

// Le <cwd>/package.json e o env; delega pra resolverDeScripts. Nunca lanca.
export async function resolverComandos(
  cwd: string, override?: Override,
): Promise<{ cmds: string[]; gate: string[]; origem: string; scripts: Record<string, string> }> {
  let scripts: Record<string, string> | null = null;
  try {
    const raw = await fs.readFile(path.join(cwd, "package.json"), "utf8");
    const j = JSON.parse(raw);
    if (j && typeof j === "object" && j.scripts && typeof j.scripts === "object") scripts = j.scripts;
  } catch { scripts = null; }
  const envCmds = (process.env.DEV_ORCHESTRA_CMDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const envGate = (process.env.DEV_ORCHESTRA_GATE || "").split(",").map((s) => s.trim()).filter(Boolean);
  return { ...resolverDeScripts(scripts, override, envCmds, envGate), scripts: scripts ?? {} };
}

// Saida de comando que falhou por AMBIENTE (executavel, node/binding, pacote, servico), nao por codigo. Pura.
// Import local ausente ('./x' ou caminho absoluto, que o ESM do Node imprime no Windows) NAO e' ambiente: e' o esperado de um teste da spec antes da implementacao.
export function ehFalhaAmbiente(saida: string): boolean {
  return /reconhecido|not recognized|command not found|ENOENT|Cannot find native binding|Unsupported engine|requires Node|Command "[^"]+" not found|Cannot find (module|package) ['"](?![.'"\/\\]|[a-z]:[\\/]|file:)|ECONNREFUSED|Can't reach database server/i.test(saida);
}

// Comando que a allowlist/gate NAO aceita (motivo) ou null. `exec` do pnpm/npm imprime 'Command "x" not
// found' ate com teste falhando (falso positivo de ambiente); migrate/seed/... muda estado fora do git, que
// o REVERTER nao desfaz. Olha o texto e o corpo do script chamado; args depois de ' -- ' (arquivos) ficam de fora.
// ponytail: so os scripts do package.json da raiz; `--filter pkg` nao le o package.json do pacote.
export function recusaComando(cmd: string, scripts: Record<string, string> = {}): string | null {
  const cabeca = cmd.split(" -- ")[0];
  if (/\b(pnpm|npm|yarn)(\.cmd)?\b.*\sexec\b/i.test(cabeca)) return "usa `exec` (imprime 'Command not found' ate com teste falhando); use o script ou o bin direto";
  const efeito = /\b(migrate|db[:\s]push|seed|db[:\s]reset|migrate[:\s]reset|drop)\b/i;
  for (const alvo of [cabeca, ...cabeca.split(/\s+/).map((t) => scripts[t]).filter(Boolean)]) {
    const m = alvo.split(" -- ")[0].match(efeito);
    if (m) return `efeito fora do git (${m[1]}): o planejador aplica depois da revisao, nao o swarm`;
  }
  return null;
}

// Mata o processo E os filhos (npm -> vite): no Windows, matar so o shell deixa o vite orfao na porta.
export function matarArvore(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") execFile("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true }, () => {});
  else try { process.kill(-pid, "SIGKILL"); } catch {} // grupo criado pelo detached do spawn
}

// Roda um comando no shell do bridge (o mesmo dos agentes e do gate). Nunca lanca, exceto cancelamento.
// Timeout/cancelamento matam a arvore inteira (matarArvore).
export async function rodarShell(cmd: string, cwd: string, signal?: AbortSignal, timeout = CMD_TIMEOUT): Promise<{ code: number | string; saida: string; timeout: boolean }> {
  if (signal?.aborted) throw new CanceladoError();
  // Pasta do node na frente do PATH: a ferramenta que abriu o MCP pode ter um PATH velho sem node/npm.
  const env: NodeJS.ProcessEnv = { ...process.env };
  const atual = env.PATH ?? env.Path ?? "";
  delete env.Path;
  env.PATH = path.dirname(process.execPath) + path.delimiter + atual;
  return new Promise((ok, falha) => {
    const p = spawn(cmd, { cwd, shell: true, windowsHide: true, env, detached: process.platform !== "win32" });
    let saida = "";
    let estourou = false;
    const junta = (b: Buffer) => { saida = (saida + b).slice(-8000); };
    p.stdout.on("data", junta);
    p.stderr.on("data", junta);
    // matar + soltar os pipes: neto que segura stdout nao pode prender o "close"
    const matar = () => { matarArvore(p.pid); p.stdout.destroy(); p.stderr.destroy(); };
    const timer = setTimeout(() => { estourou = true; matar(); }, timeout);
    signal?.addEventListener("abort", matar, { once: true });
    p.on("error", (e) => junta(Buffer.from(String(e?.message ?? e))));
    p.on("close", (code, sinal) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", matar);
      if (signal?.aborted) return falha(new CanceladoError());
      ok({ code: code === 0 && !estourou ? 0 : code ?? sinal ?? "?", saida: saida.slice(-4000), timeout: estourou });
    });
  });
}

export type ItemPreflight = { cmd: string; classe: "ok" | "esperada" | "ambiente" | "recusado"; motivo?: string; saida: string; ms: number };

// Roda allowlist + gate NA BASELINE pelo shell do bridge, antes de gastar 1 token, em paralelo (ate CONCORRENCIA).
// Falha de teste/typecheck e' esperada (spec sem implementacao); ambiente (padrao/timeout) ou comando recusado = nao ok.
export async function preflight(
  cwd: string, cmds: string[], gateCmds: string[], scripts: Record<string, string>, signal?: AbortSignal, timeout = CMD_TIMEOUT,
): Promise<{ ok: boolean; itens: ItemPreflight[] }> {
  const unicos = [...new Set([...cmds, ...gateCmds])];
  const recusados: ItemPreflight[] = [];
  for (const cmd of unicos) {
    const motivo = recusaComando(cmd, scripts);
    if (motivo) recusados.push({ cmd, classe: "recusado", motivo, saida: "", ms: 0 });
  }
  if (recusados.length) return { ok: false, itens: recusados }; // recusa nao executa nada (migrate nao pode rodar nem aqui)
  const itens = await mapearConcorrente(unicos, CONCORRENCIA, async (cmd) => {
    const t0 = Date.now();
    // comandos do GATE usam o timeout proprio (a suite inteira pode passar de 2 min); os da allowlist, o dos agentes.
    const to = gateCmds.includes(cmd) ? GATE_TIMEOUT : timeout;
    const r = await rodarShell(cmd, cwd, signal, to);
    const ms = Date.now() - t0;
    const classe = r.code === 0 ? "ok" : r.timeout || ehFalhaAmbiente(r.saida) ? "ambiente" : "esperada";
    return { cmd, classe, motivo: r.timeout ? `timeout (${to}ms)` : r.code === 0 ? undefined : "exit " + r.code, saida: r.saida, ms } as ItemPreflight;
  });
  return { ok: itens.every((i) => i.classe === "ok" || i.classe === "esperada"), itens };
}

// Assinatura deterministica do working tree (rastreados + modificados + untracked) via index temporario:
// sobrevive ao `git commit -m "test: spec..."` entre doctor_orchestra e executar_orchestra sem falsos hits.
export async function assinaturaArvore(cwd: string): Promise<string> {
  let idxRel: string;
  try {
    idxRel = (await git(cwd, ["rev-parse", "--git-path", "index"])).trim();
    if (!idxRel) return "";
  } catch { return ""; }
  const idxReal = path.isAbsolute(idxRel) ? idxRel : path.resolve(cwd, idxRel);
  const tmpIdx = path.join(os.tmpdir(), "dev-orchestra-idx-" + randomUUID());
  const env = { ...process.env, GIT_INDEX_FILE: tmpIdx };
  try {
    try { await fs.copyFile(idxReal, tmpIdx); } catch {} // repo sem commit inicial pode nao ter index ainda
    await pexec("git", ["add", "-A"], { cwd, env, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    const { stdout } = await pexec("git", ["write-tree"], { cwd, env, windowsHide: true, maxBuffer: 1024 * 1024 });
    return stdout.trim();
  } catch {
    return "";
  } finally {
    await fs.rm(tmpIdx, { force: true }).catch(() => {});
    await fs.rm(tmpIdx + ".lock", { force: true }).catch(() => {});
  }
}

const PREFLIGHT_CACHE_TTL_MS = 10 * 60_000;
const cachePreflight = new Map<string, { ts: number; res: { ok: boolean; itens: ItemPreflight[] } }>();
export function limparCachePreflight(): void { cachePreflight.clear(); }

// Preflight com cache em memoria (TTL 10 min) chaveado por cwd + assinaturaArvore + comandos unicos.
export async function preflightCacheado(
  cwd: string, cmds: string[], gateCmds: string[], scripts: Record<string, string>,
  signal?: AbortSignal, timeout = CMD_TIMEOUT, agora: () => number = Date.now,
): Promise<{ ok: boolean; itens: ItemPreflight[]; cacheHit: boolean }> {
  const unicos = [...new Set([...cmds, ...gateCmds])];
  if (unicos.some((c) => recusaComando(c, scripts))) {
    const res = await preflight(cwd, cmds, gateCmds, scripts, signal, timeout);
    return { ...res, cacheHit: false };
  }
  const sha = await assinaturaArvore(cwd);
  const cwdNorm = process.platform === "win32" ? path.resolve(cwd).toLowerCase() : path.resolve(cwd);
  const chave = sha ? `${cwdNorm}\n${sha}\n${JSON.stringify(unicos)}` : "";
  if (chave) {
    const hit = cachePreflight.get(chave);
    if (hit && agora() - hit.ts < PREFLIGHT_CACHE_TTL_MS) {
      return { ok: hit.res.ok, itens: hit.res.itens.map((i) => ({ ...i })), cacheHit: true };
    }
    if (hit) cachePreflight.delete(chave);
  }
  const res = await preflight(cwd, cmds, gateCmds, scripts, signal, timeout);
  if (chave && res.ok) {
    if (cachePreflight.size >= 32) {
      const primeira = cachePreflight.keys().next().value;
      if (primeira) cachePreflight.delete(primeira);
    }
    cachePreflight.set(chave, { ts: agora(), res });
  }
  return { ...res, cacheHit: false };
}

// Texto da tabela do doctor/painel. Saida so pra quem nao passou (cauda curta).
export function textoPreflight(itens: ItemPreflight[]): string {
  const rot = { ok: "[ok]       ", esperada: "[esperada] ", ambiente: "[AMBIENTE] ", recusado: "[RECUSADO] " };
  return itens.map((i) => {
    let l = `${rot[i.classe]} ${i.cmd}  ${(i.ms / 1000).toFixed(1)}s${i.motivo ? "  " + i.motivo : ""}`;
    if (i.classe !== "ok" && i.saida) l += "\n" + i.saida.trim().slice(-1500).split("\n").map((s) => "      | " + s).join("\n");
    return l;
  }).join("\n");
}

// Falha de ambiente no meio da run: sobe ate o construir/rodar, que param tudo (ENV-FAILED).
export class AmbienteError extends Error {
  tokensIn = 0; tokensOut = 0; tokensCache = 0;
  constructor(public cmd: string, public saida: string) { super("falha de ambiente: " + cmd); }
}

// Normaliza caminho relativo pra comparacao (alvos, isolamento de onda, cache de ignore). win32 e' case-insensitive.
export function chaveAlvo(rel: string): string {
  const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/").replace(/\/$/, "");
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

// Guarda de escrita (motivo ou null): o agente nao "conserta" ambiente criando shim, mexendo em
// node_modules, gerado/ignorado ou migration. Caminho listado em arquivos_alvo passa (exceto node_modules). Pura.
// atual/novo (opcionais): conteudo antes/depois; novo=null e' exclusao. package.json nao pode mudar "scripts",
// nem em arquivos_alvo: pre/post-hook ou corpo trocado faria um `npm run` permitido rodar codigo arbitrario.
export function escritaProibida(rel: string, alvos: string[], ignorado: boolean, exes: Set<string>,
  atual?: string, novo?: string | null): string | null {
  const p = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  if (/(^|\/)node_modules\//i.test(p)) return "node_modules nao se edita";
  if (/(^|\/)(\.npmrc|\.yarnrc(\.yml)?|\.pnpmfile\.c?js)$/i.test(p))
    return "config do gerenciador de pacotes (.npmrc/.yarnrc/.pnpmfile) nao se edita: node-options/script-shell/hooks burlariam a allowlist de comandos";
  if (novo !== undefined && /(^|\/)package\.json$/i.test(p)) {
    const scripts = (s: string | null | undefined) => (s ? JSON.stringify(JSON.parse(s).scripts ?? {}) : "{}");
    try { if (scripts(atual) !== scripts(novo)) return "a secao \"scripts\" do package.json nao pode ser adicionada/alterada/removida pelo swarm (burlaria a allowlist de comandos); mude so as outras chaves ou peca ao planejador"; }
    catch { return "package.json precisa continuar JSON valido"; }
  }
  if (alvos.some((a) => a.replace(/\\/g, "/").replace(/^\.\//, "") === p)) return null;
  const nome = p.split("/").pop() || p;
  if (/\.(cmd|bat|ps1|exe)$/i.test(nome) || (!nome.includes(".") && exes.has(nome.toLowerCase())))
    return "parece shim de executavel; falha de ambiente nao se conserta pelo codigo";
  if (/(^|\/)migrations\//i.test(p)) return "migration e' do planejador, nao do swarm";
  if (ignorado) return "arquivo ignorado pelo git (gerado/build)";
  return null;
}

// Nome do executavel (1o token, sem pasta e sem extensao) de cada comando: alimenta a guarda de shim.
export function exesDe(cmds: string[]): Set<string> {
  return new Set(cmds.map((c) => {
    const m = c.trim().match(/^"([^"]+)"|^(\S+)/);
    return (m?.[1] ?? m?.[2] ?? "").split(/[\\/]/).pop()!.replace(/\.[^.]+$/, "").toLowerCase();
  }).filter(Boolean));
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await pexec("git", args, { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}
async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  try { await git(cwd, args); return true; } catch { return false; }
}
async function ensureIdentity(cwd: string): Promise<void> {
  if (!(await gitOk(cwd, ["config", "user.email"]))) await git(cwd, ["config", "user.email", "swarm@dev-orchestra.local"]);
  if (!(await gitOk(cwd, ["config", "user.name"]))) await git(cwd, ["config", "user.name", "Dev Orchestra Swarm"]);
}

export function slug(feature: string): string {
  const s = feature.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return s || "feature";
}

// SNAPSHOT do estado original ANTES de qualquer agente. Devolve baselineRef (pra reverter) + branch de
// trabalho + base (branch de origem da run, capturada ANTES de criar/trocar pra branch da run).
export async function baseline(cwd: string, feature: string, emit: Emitir): Promise<{ baselineRef: string; branch: string; base: string }> {
  const repo = await gitOk(cwd, ["rev-parse", "--is-inside-work-tree"]);
  const branch = "orchestra/" + slug(feature);
  let baselineRef: string;
  let base = ""; // branch de origem da run ('' = desconhecida: ja' na branch da run, detached ou vazio)
  let jaNaBranch = false;
  if (!repo) {
    emit({ t: "fase", nome: "baseline", info: "git init (novo repo)" });
    await git(cwd, ["init"]);
    base = (await git(cwd, ["branch", "--show-current"])).trim(); // branch criada pelo init
    await ensureIdentity(cwd);
    await git(cwd, ["add", "-A"]);
    if (await gitOk(cwd, ["commit", "-m", "baseline: estado antes do orchestra"])) {
      baselineRef = (await git(cwd, ["rev-parse", "HEAD"])).trim();
    } else {
      // pasta vazia: cria um commit raiz vazio so pra ter baselineRef
      await git(cwd, ["commit", "--allow-empty", "-m", "baseline: estado antes do orchestra"]);
      baselineRef = (await git(cwd, ["rev-parse", "HEAD"])).trim();
    }
  } else {
    const atual = (await git(cwd, ["branch", "--show-current"])).trim();
    const sujeira = (await git(cwd, ["status", "--porcelain"])).trim();
    // WIP fora da branch da run nunca pode entrar no commit da run: aborta ANTES de criar/mexer em branch.
    if (sujeira && atual !== branch) throw new Error("o projeto tem mudanças não commitadas: faça commit ou stash antes de rodar o orchestra");
    await ensureIdentity(cwd);
    jaNaBranch = atual === branch;
    // base = branch atual capturada ANTES de criar/trocar pra branch da run; ja' nela (correcao) = desconhecida
    base = jaNaBranch ? "" : atual;
    // so na branch da run (run de correcao) captura WIP sem mexer no working tree; se limpo, usa HEAD
    baselineRef = sujeira ? (await git(cwd, ["stash", "create"]).catch(() => "")).trim() : "";
    baselineRef = baselineRef || (await git(cwd, ["rev-parse", "HEAD"]).catch(() => "")).trim();
  }
  emit({ t: "fase", nome: "baseline", info: baselineRef ? baselineRef.slice(0, 8) : "(vazio)" });
  if (jaNaBranch) emit({ t: "fase", nome: "branch", info: branch });
  else if (await gitOk(cwd, ["checkout", "-b", branch])) emit({ t: "fase", nome: "branch", info: branch });
  else { await git(cwd, ["checkout", branch]); emit({ t: "fase", nome: "branch", info: branch + " (existente)" }); }
  return { baselineRef, branch, base };
}

// Guarda anti-destruicao: escrita que zera, encolhe demais, trunca, ou perde marcador estrutural e' recusada.
export function destrutivo(arquivo: string, antes: string, depois: string): string | null {
  const d = depois.trim();
  if (!d) return "saida vazia";
  if (antes.length > 200 && d.length < antes.length * 0.5) return `encolheu demais (${antes.length}->${d.length})`;
  const ext = arquivo.toLowerCase();
  if (ext.endsWith(".html") || ext.endsWith(".htm")) {
    // perda de tag de abertura OU de fechamento (truncamento) => destrutivo
    for (const [re, nome] of [[/<html[\s>]/i, "<html>"], [/<body[\s>]/i, "<body>"], [/<\/html>/i, "</html>"], [/<\/body>/i, "</body>"]] as const) {
      if (re.test(antes) && !re.test(depois)) return `perdeu ${nome} (provavel truncamento)`;
    }
  }
  return null;
}

// Converte um glob simples (suporta * e **) em regex ancorada, sem lib externa.
function globRe(g: string): RegExp {
  let esc = g.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); // escapa os meta-regex (inclusive * e ?)
  esc = esc.replace(/\\\*\\\*/g, ".*").replace(/\\\*/g, "[^/]*").replace(/\\\?/g, ".");
  return new RegExp("^" + esc + "$");
}

// Trava anti-alterar-teste: pura, decide se um caminho relativo aponta pra um arquivo de TESTE.
// Configuravel por DEV_ORCHESTRA_TEST_GLOB (csv de globs); sem ela, o default cobre os padroes comuns.
export function ehTeste(rel: string): boolean {
  const p = rel.replace(/\\/g, "/"); // normaliza separador pro dashboard/FS
  const nome = p.split("/").pop() || p;
  const globs = (process.env.DEV_ORCHESTRA_TEST_GLOB || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (globs.length) return globs.some((g) => globRe(g).test(p) || globRe(g).test(nome));
  if (/\.(test|spec)\./i.test(nome)) return true;                       // foo.test.*, foo.spec.*
  if (/^test_.*\.py$/i.test(nome)) return true;                         // test_*.py
  if (/_test\.py$/i.test(nome)) return true;                            // *_test.py
  if (/_test\.go$/i.test(nome)) return true;                            // *_test.go
  if (/(^|\/)__tests__\//.test(p)) return true;                         // .../__tests__/...
  if (/(^|\/)tests\//.test(p)) return true;                             // tests/... ou .../tests/...
  return false;
}

// Custo em USD do slice: Go e' assinatura (0); senao PEAK nos dias uteis (UTC) 01h-04h e 06h-10h, senao
// OFF-PEAK. Precos por milhao de tokens via env (defaults da DeepSeek nativa / V4.1 Flash 1214).
export function custoUSD(
  tin: number, tout: number, when: Date = new Date(), provedor: string = PROVEDOR_ID, tcache = 0,
): number {
  if (provedor === "go") return 0; // assinatura: nao ha custo por token
  const dia = when.getUTCDay();   // 0=domingo, 6=sabado
  const hora = when.getUTCHours();
  const peak = dia >= 1 && dia <= 5 && ((hora >= 1 && hora < 4) || (hora >= 6 && hora < 10));
  const inP = Number(process.env.DEV_ORCHESTRA_PRICE_IN_PEAK ?? "0.30");
  const inO = Number(process.env.DEV_ORCHESTRA_PRICE_IN_OFFPEAK ?? "0.15");
  const cacheP = Number(process.env.DEV_ORCHESTRA_PRICE_CACHE_PEAK ?? "0.006");
  const cacheO = Number(process.env.DEV_ORCHESTRA_PRICE_CACHE_OFFPEAK ?? "0.003");
  const outP = Number(process.env.DEV_ORCHESTRA_PRICE_OUT_PEAK ?? "1.20");
  const outO = Number(process.env.DEV_ORCHESTRA_PRICE_OUT_OFFPEAK ?? "0.60");
  const cache = Math.max(0, Math.min(tin, tcache));
  const semCache = tin - cache;
  return (semCache / 1e6) * (peak ? inP : inO) + (cache / 1e6) * (peak ? cacheP : cacheO) + (tout / 1e6) * (peak ? outP : outO);
}

// Evento de metrica do slice (o dashboard consome pra agregar a run). Tipado localmente pra compilar
// mesmo antes do union Evento ganhar a variante "metrica" (quando ganhar, continua valido).
type EventoMetrica = {
  t: "metrica"; slice: number; iteracoes: number; passouDePrimeira: boolean;
  tocouNoTeste: number; falhasAmbiente: number; tokensIn: number; tokensOut: number; tokensCache?: number; custoUSD: number; ms: number;
};

// Resolve um caminho relativo garantindo que fica DENTRO do projeto; senao null.
export function dentro(base: string, rel: string): string | null {
  const alvo = path.resolve(base, rel);
  return alvo === base || alvo.startsWith(base + path.sep) ? alvo : null;
}

// Ferramentas expostas ao agente (formato Anthropic tool-use).
export const FERRAMENTAS: Ferramenta[] = [
  { name: "ler_arquivo", description: "Le o conteudo de um arquivo do projeto (caminho relativo). Use inicio/fim (1-based) para ler so' um trecho de arquivos grandes.",
    input_schema: { type: "object", properties: { caminho: { type: "string" }, inicio: { type: "number" }, fim: { type: "number" } }, required: ["caminho"] } },
  { name: "listar", description: "Lista arquivos/pastas de um diretorio do projeto (relativo). Use '.' pra raiz.",
    input_schema: { type: "object", properties: { caminho: { type: "string" } }, required: ["caminho"] } },
  { name: "buscar", description: "Busca um regex (ou texto) nos arquivos do projeto e devolve 'arquivo:linha: texto'. caminho opcional restringe a uma pasta.",
    input_schema: { type: "object", properties: { padrao: { type: "string" }, caminho: { type: "string" } }, required: ["padrao"] } },
  { name: "escrever_arquivo", description: "Escreve/substitui o conteudo COMPLETO e final de um arquivo (sem cercas markdown). Use pra arquivo NOVO; pra mudar arquivo existente prefira editar_arquivo.",
    input_schema: { type: "object", properties: { caminho: { type: "string" }, conteudo: { type: "string" } }, required: ["caminho", "conteudo"] } },
  { name: "editar_arquivo", description: "Troca UM trecho de um arquivo existente: 'antigo' tem que aparecer exatamente uma vez (copie do ler_arquivo, com indentacao; inclua contexto se repetir).",
    input_schema: { type: "object", properties: { caminho: { type: "string" }, antigo: { type: "string" }, novo: { type: "string" } }, required: ["caminho", "antigo", "novo"] } },
  { name: "apagar_arquivo", description: "Apaga UM arquivo do projeto (caminho relativo). Use quando a tarefa pede remover arquivo; nao crie script pra apagar.",
    input_schema: { type: "object", properties: { caminho: { type: "string" } }, required: ["caminho"] } },
  { name: "rodar_comando", description: "Roda um comando de verificacao permitido (build/teste/typecheck) na raiz do projeto.",
    input_schema: { type: "object", properties: { comando: { type: "string" } }, required: ["comando"] } },
];

export type CtxAgente = {
  base: string; escritos: Set<string>; comandos: string[]; cmds: string[]; emit: Emitir; sliceIdx: number;
  alvos: string[]; exes: Set<string>;
  falhasCmd: number; falhasAmbiente: number; tokensIn: number; tokensOut: number; tokensCache?: number; tocouNoTeste: number;
  ultimaVerificacaoOk: boolean | null; signal?: AbortSignal;
  ignoreCache?: Map<string, boolean>;
  diffsPendentes?: Promise<void>[];
  paralela?: boolean;
  instruidoUsuario?: boolean;
  reservasOnda?: Map<string, number>;
};

const DIRS_IGNORADOS = new Set(["node_modules", ".git", "dist", "build", ".next", ".orchestra", ".claude", ".turbo", "coverage"]);

async function listarArquivosPodados(dir: string): Promise<string[]> {
  const out: string[] = [];
  const pilha = [dir];
  while (pilha.length) {
    const atual = pilha.pop()!;
    let entradas;
    try { entradas = await fs.readdir(atual, { withFileTypes: true }); }
    catch { continue; }
    entradas.sort((a, b) => a.name.localeCompare(b.name));
    const subdirs: string[] = [];
    for (const e of entradas) {
      const full = path.join(atual, e.name);
      if (e.isDirectory()) {
        if (!DIRS_IGNORADOS.has(e.name)) subdirs.push(full);
      } else if (e.isFile()) {
        out.push(full);
      }
    }
    for (let i = subdirs.length - 1; i >= 0; i--) pilha.push(subdirs[i]);
  }
  return out;
}

async function estaIgnorado(ctx: CtxAgente, rel: string): Promise<boolean> {
  const k = chaveAlvo(rel);
  const cache = (ctx.ignoreCache ??= new Map());
  if (cache.has(k)) return cache.get(k)!;
  const r = await gitOk(ctx.base, ["check-ignore", "-q", "--", rel]);
  cache.set(k, r);
  return r;
}

function agendarDiff(ctx: CtxAgente, rel: string): void {
  const p = git(ctx.base, ["diff", "--", rel])
    .catch(() => "(diff indisponivel)")
    .then((patch) => ctx.emit({ t: "diff", arquivo: rel, patch }));
  (ctx.diffsPendentes ??= []).push(p);
}

// Em onda paralela (>1 slice), isola a escrita nos arquivos_alvo da slice (ou teste novo exclusivo / instrucao do usuario).
function checarIsolamentoOnda(ctx: CtxAgente, rel: string, ehNovoTeste: boolean): string | null {
  if (!ctx.paralela) return null;
  const k = chaveAlvo(rel);
  const dono = ctx.reservasOnda?.get(k);
  if (dono !== undefined && dono !== ctx.sliceIdx) {
    return `arquivo em uso por outra slice paralela (S${dono})`;
  }
  const nosAlvos = ctx.alvos.some((a) => chaveAlvo(a) === k);
  if (!nosAlvos && !ehNovoTeste && !ctx.instruidoUsuario) {
    return `fora dos arquivos_alvo em onda paralela; foque em: ${ctx.alvos.join(", ")}`;
  }
  ctx.reservasOnda?.set(k, ctx.sliceIdx);
  return null;
}

// Executa UMA ferramenta e devolve o texto de resultado que volta pro agente (nunca lanca).
export async function execFerramenta(ctx: CtxAgente, nome: string, input: any): Promise<string> {
  const { base, emit, sliceIdx } = ctx;
  const tool = (alvo: string | undefined, ok: boolean, resumo?: string) => emit({ t: "tool", slice: sliceIdx, nome, alvo, ok, resumo });
  try {
    if (nome === "ler_arquivo") {
      const caminho = String(input?.caminho ?? "");
      const alvo = dentro(base, caminho);
      if (!alvo) { tool(caminho, false, "fora do projeto"); return "ERRO: caminho fora do projeto"; }
      try {
        const c = await fs.readFile(alvo, "utf8");
        const ini = input?.inicio !== undefined && Number.isFinite(Number(input.inicio)) && Number(input.inicio) >= 1 ? Math.trunc(Number(input.inicio)) : null;
        const fimL = input?.fim !== undefined && Number.isFinite(Number(input.fim)) && Number(input.fim) >= 1 ? Math.trunc(Number(input.fim)) : null;
        tool(caminho, true);
        if (ini === null && fimL === null) return c;
        const linhas = c.split("\n");
        const a = Math.max(1, ini ?? 1);
        const b = Math.min(linhas.length, fimL ?? linhas.length);
        if (a > linhas.length || a > b) return `(vazio: arquivo tem ${linhas.length} linhas)`;
        return `[linhas ${a}-${b} de ${linhas.length}]\n` + linhas.slice(a - 1, b).join("\n");
      }
      catch { tool(caminho, false, "nao existe"); return "ERRO: arquivo nao existe"; }
    }
    if (nome === "listar") {
      const caminho = String(input?.caminho ?? ".");
      const alvo = dentro(base, caminho);
      if (!alvo) { tool(caminho, false, "fora do projeto"); return "ERRO: caminho fora do projeto"; }
      try {
        const itens = await fs.readdir(alvo, { withFileTypes: true });
        tool(caminho, true);
        return itens.map((e) => (e.isDirectory() ? e.name + "/" : e.name)).join("\n") || "(vazio)";
      } catch { tool(caminho, false, "nao existe"); return "ERRO: diretorio nao existe"; }
    }
    if (nome === "buscar") {
      const padrao = String(input?.padrao ?? "");
      const caminho = String(input?.caminho ?? ".");
      const dir = dentro(base, caminho);
      if (!dir) { tool(caminho, false, "fora do projeto"); return "ERRO: caminho fora do projeto"; }
      let re: RegExp;
      try { re = new RegExp(padrao, "i"); } catch { re = new RegExp(padrao.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"); }
      try {
        if (!(await fs.stat(dir)).isDirectory()) throw 0;
      } catch { tool(caminho, false, "nao existe"); return "ERRO: diretorio nao existe"; }
      const arquivos = await listarArquivosPodados(dir);
      const achados: string[] = [];
      let cortado = false;
      for (let start = 0; start < arquivos.length && !cortado; start += 16) {
        const lote = arquivos.slice(start, start + 16);
        const porArq = await Promise.all(lote.map(async (full) => {
          try {
            const st = await fs.stat(full);
            if (st.size > 1e6) return [];
            const c = await fs.readFile(full, "utf8");
            const rel = path.relative(base, full).replace(/\\/g, "/");
            const hits: string[] = [];
            const linhas = c.split("\n");
            for (let i = 0; i < linhas.length && hits.length < 100; i++) {
              if (re.test(linhas[i])) hits.push(`${rel}:${i + 1}: ${linhas[i].trim().slice(0, 200)}`);
            }
            return hits;
          } catch { return []; }
        }));
        for (const hits of porArq) {
          for (const h of hits) {
            if (achados.length >= 100) { cortado = true; break; }
            achados.push(h);
          }
          if (cortado) break;
        }
      }
      if (cortado) achados.push("(cortado em 100 resultados; refine o padrao)");
      tool(padrao, true);
      return achados.join("\n") || "(nenhum resultado)";
    }
    if (nome === "escrever_arquivo" || nome === "editar_arquivo") {
      const rel = String(input?.caminho ?? "");
      const alvo = dentro(base, rel);
      if (!alvo) { tool(rel, false, "fora do projeto"); return "ERRO: caminho fora do projeto"; }
      let atual = "";
      try { atual = await fs.readFile(alvo, "utf8"); } catch {}
      let conteudo: string;
      if (nome === "editar_arquivo") {
        if (!atual) { tool(rel, false, "nao existe"); return "ERRO: arquivo nao existe (use escrever_arquivo pra criar)"; }
        // arquivo CRLF: o modelo costuma mandar so \n, entao casa o final de linha do arquivo
        const eol = (s: string) => (atual.includes("\r\n") ? s.replace(/\r?\n/g, "\r\n") : s);
        const antigo = eol(String(input?.antigo ?? ""));
        input = { ...input, novo: eol(String(input?.novo ?? "")) };
        const n = antigo ? atual.split(antigo).length - 1 : 0;
        if (n !== 1) {
          tool(rel, false, n ? `trecho aparece ${n}x` : "trecho nao encontrado");
          return n ? `ERRO: 'antigo' aparece ${n} vezes; inclua mais contexto pra ficar unico`
                   : "ERRO: 'antigo' nao encontrado; releia o arquivo e copie o trecho exato";
        }
        conteudo = atual.replace(antigo, () => String(input?.novo ?? ""));
      } else {
        conteudo = String(input?.conteudo ?? "");
      }
      // Trava: teste que JA existe e' imutavel (criar teste novo continua permitido). Antes do guard destrutivo.
      if (ehTeste(rel) && atual) {
        ctx.tocouNoTeste++;
        tool(rel, false, "arquivo de teste (imutavel)");
        return "RECUSADO (teste imutavel): altere o codigo, nao o teste";
      }
      const ignorado = await estaIgnorado(ctx, rel);
      const proibido = escritaProibida(rel, ctx.alvos, ignorado, ctx.exes, atual, conteudo);
      if (proibido) { tool(rel, false, proibido); return `RECUSADO (fora do que o swarm pode escrever): ${proibido}`; }
      const isolado = checarIsolamentoOnda(ctx, rel, ehTeste(rel) && !atual);
      if (isolado) { tool(rel, false, isolado); return `RECUSADO (${isolado})`; }
      const motivo = atual ? destrutivo(rel, atual, conteudo) : (conteudo.trim() ? null : "saida vazia");
      if (motivo) { tool(rel, false, motivo); return `RECUSADO (original preservado): ${motivo}`; }
      await fs.mkdir(path.dirname(alvo), { recursive: true });
      await fs.writeFile(alvo, conteudo, "utf8");
      ctx.escritos.add(rel);
      tool(rel, true);
      agendarDiff(ctx, rel);
      return "ok";
    }
    if (nome === "apagar_arquivo") {
      const rel = String(input?.caminho ?? "");
      const alvo = dentro(base, rel);
      if (!alvo || alvo === base) { tool(rel, false, "fora do projeto"); return "ERRO: caminho fora do projeto"; }
      let atual: string;
      try { if (!(await fs.stat(alvo)).isFile()) throw 0; atual = await fs.readFile(alvo, "utf8"); }
      catch { tool(rel, false, "nao existe"); return "ERRO: arquivo nao existe (so apaga arquivo, nao pasta)"; }
      if (ehTeste(rel)) {
        ctx.tocouNoTeste++;
        tool(rel, false, "arquivo de teste (imutavel)");
        return "RECUSADO (teste imutavel): altere o codigo, nao o teste";
      }
      const ignorado = await estaIgnorado(ctx, rel);
      const proibido = escritaProibida(rel, ctx.alvos, ignorado, ctx.exes, atual, null);
      if (proibido) { tool(rel, false, proibido); return `RECUSADO (fora do que o swarm pode apagar): ${proibido}`; }
      const isolado = checarIsolamentoOnda(ctx, rel, false);
      if (isolado) { tool(rel, false, isolado); return `RECUSADO (${isolado})`; }
      await fs.unlink(alvo);
      ctx.escritos.add(rel);
      tool(rel, true);
      agendarDiff(ctx, rel);
      return "ok (apagado)";
    }
    if (nome === "rodar_comando") {
      const cmd = String(input?.comando ?? "").trim();
      if (!ctx.cmds.includes(cmd)) { tool(cmd, false, "nao permitido"); return `ERRO: comando nao permitido. Allowlist: ${ctx.cmds.join(" | ") || "(vazia)"}`; }
      emit({ t: "comando", slice: sliceIdx, cmd, status: "rodando" }); // UI mostra "rodando <cmd> ha Ns"
      const { code, saida } = await rodarShell(cmd, base, ctx.signal);
      const ok = code === 0;
      ctx.comandos.push(ok ? cmd : cmd + " (exit " + code + ")");
      ctx.ultimaVerificacaoOk = ok;
      emit({ t: "tool", slice: sliceIdx, nome, alvo: cmd, ok, resumo: ok ? undefined : "exit " + code, saida });
      if (ok) return `exit 0\n${saida}`;
      // ambiente nao se conserta editando codigo: para a run (ENV-FAILED) em vez de deixar o agente improvisar
      if (ehFalhaAmbiente(saida)) { ctx.falhasAmbiente++; throw new AmbienteError(cmd, saida); }
      ctx.falhasCmd++;
      return `exit ${code}\n${saida}`;
    }
    tool(nome, false, "ferramenta desconhecida");
    return `ERRO: ferramenta desconhecida: ${nome}`;
  } catch (e: any) {
    if (e instanceof CanceladoError || e instanceof AmbienteError) throw e;
    tool(nome, false, String(e?.message ?? e));
    return "ERRO: " + (e?.message ?? e);
  }
}

const ORCAMENTO_ALVOS_BYTES = 32 * 1024;
const LIMITE_ARQUIVO_ALVO_BYTES = 24 * 1024;

// Pre-injeta o conteudo dos arquivos_alvo existentes no turno 0 (ate 32 KB) para poupar 1-2 turnos de leitura
// e manter o prefixo de KV cache imutavel durante toda a slice.
export async function montarContextoAlvos(base: string, alvos: string[]): Promise<string> {
  if (!alvos.length) return "";
  const blocos: string[] = [];
  let usado = 0;
  const vistos = new Set<string>();
  for (const rel of alvos) {
    const k = chaveAlvo(rel);
    if (!k || vistos.has(k)) continue;
    vistos.add(k);
    const alvo = dentro(base, rel);
    if (!alvo || /(^|\/)node_modules(\/|$)/i.test(k)) continue;
    try {
      const st = await fs.stat(alvo);
      if (!st.isFile()) continue;
      if (st.size > LIMITE_ARQUIVO_ALVO_BYTES || usado + st.size > ORCAMENTO_ALVOS_BYTES) {
        blocos.push(`--- ${rel} [arquivo existente: ${st.size} bytes — use ler_arquivo com inicio/fim] ---`);
        continue;
      }
      const c = await fs.readFile(alvo, "utf8");
      usado += st.size;
      blocos.push(`--- ${rel} ---\n${c}`);
    } catch {
      blocos.push(`--- ${rel} (novo arquivo) ---`);
    }
  }
  return blocos.length ? "\n\nConteudo atual dos arquivos-alvo:\n" + blocos.join("\n\n") : "";
}

const TOOLS_LEITURA = new Set(["ler_arquivo", "listar", "buscar"]);
const TOOLS_ESCRITA = new Set(["escrever_arquivo", "editar_arquivo", "apagar_arquivo"]);

// Executa tool_use do mesmo turno em lotes paralelos seguros (aproveitando parallel tool calling do V4.1 1214):
// leituras contiguas em paralelo; escritas contiguas em arquivos distintos em paralelo; mesmo arquivo ou rodar_comando em serie.
export async function executarLoteTools(
  ctx: CtxAgente,
  usos: { id: string; name: string; input: any }[],
  execFn: (ctx: CtxAgente, nome: string, input: any) => Promise<string> = execFerramenta,
): Promise<{ type: "tool_result"; tool_use_id: string; content: string }[]> {
  const resultados: { type: "tool_result"; tool_use_id: string; content: string }[] = [];
  let lote: { id: string; name: string; input: any }[] = [];
  let modoLote: "leitura" | "escrita" | null = null;
  const arqsLote = new Set<string>();

  const descarregar = async () => {
    if (!lote.length) return;
    const atual = lote;
    lote = [];
    modoLote = null;
    arqsLote.clear();
    const outs = atual.length === 1
      ? [await execFn(ctx, atual[0].name, atual[0].input)]
      : await Promise.all(atual.map((u) => execFn(ctx, u.name, u.input)));
    for (let i = 0; i < atual.length; i++) {
      resultados.push({ type: "tool_result", tool_use_id: atual[i].id, content: outs[i] });
    }
  };

  for (const u of usos) {
    if (TOOLS_LEITURA.has(u.name)) {
      if (modoLote !== "leitura") await descarregar();
      modoLote = "leitura";
      lote.push(u);
      continue;
    }
    if (TOOLS_ESCRITA.has(u.name)) {
      const k = chaveAlvo(String(u.input?.caminho ?? ""));
      if (modoLote !== "escrita" || !k || arqsLote.has(k)) await descarregar();
      modoLote = "escrita";
      if (k) arqsLote.add(k);
      lote.push(u);
      continue;
    }
    await descarregar();
    const out = await execFn(ctx, u.name, u.input);
    resultados.push({ type: "tool_result", tool_use_id: u.id, content: out });
  }
  await descarregar();
  return resultados;
}

// UM agente: loop multi-turn tool_use<->tool_result ate end_turn ou o teto de turnos.
// msgFn injetavel pro selftest (client fake, sem rede). sliceIdx identifica o card/feed no dashboard
// (slices do plano usam 1..N). cmds e' a allowlist resolvida.
// Erro de API/turno vira slice falha COM os tokens ja gastos; cancelamento (CanceladoError) sobe.
export async function agente(
  base: string, feature: string, t: Tarefa, emit: Emitir, sliceIdx: number, cmds: string[], msgFn: MensagemFn = mensagemReal,
  signal?: AbortSignal, caixa?: CaixaSlice, ondaOpts?: { paralela?: boolean; reservasOnda?: Map<string, number> },
): Promise<{
  escritos: string[]; comandos: string[]; ok: boolean; motivo: string; semMudancas: boolean;
  iteracoes: number; passouDePrimeira: boolean; tocouNoTeste: number; falhasAmbiente: number; tokensIn: number; tokensOut: number; tokensCache: number;
}> {
  const sys =
    "Voce e um agente CODER de um swarm. Implemente a tarefa editando o projeto pelas ferramentas. " +
    "Fluxo: ache o que importa (buscar/listar/ler_arquivo); os arquivos-alvo ja incluidos no pedido inicial estao atualizados (nao chame ler_arquivo neles antes de editar). " +
    "Quando precisar ler/buscar varios arquivos ou editar arquivos independentes, agrupe as tool calls no MESMO turno em paralelo. " +
    "Mude arquivo existente com editar_arquivo (trecho antigo -> novo) e crie arquivo novo com escrever_arquivo (conteudo COMPLETO, sem cercas ```); remova arquivo com apagar_arquivo; havendo comando de verificacao permitido rode " +
    "com rodar_comando e conserte os erros ate passar. Ao EDITAR arquivo existente, preserve toda a estrutura; " +
    "mude so o que a tarefa pede. Quando terminar, responda um resumo curto (sem mais tool calls). " +
    "Rode so o comando de verificacao desta slice (nao rode suites extras); assim que passar, encerre com o resumo. " +
    "Se chegar uma mensagem comecando com 'INSTRUCAO DO USUARIO:', ela vem do dono da run durante a execucao e tem prioridade sobre a tarefa original: cumpra-a (mesmo que mude arquivos fora dos alvos) antes de terminar.";
  const contextoAlvos = await montarContextoAlvos(base, t.arquivos_alvo);
  const user =
    `Feature: ${feature}\nTarefa: ${t.tarefa}\nArquivos-alvo: ${t.arquivos_alvo.join(", ") || "(voce decide)"}\n` +
    `Detalhes: ${t.descricao}\n` +
    (cmds.length ? `Comandos de verificacao permitidos: ${cmds.join(" | ")}` : "Sem comandos de verificacao disponiveis.") +
    contextoAlvos;
  const ctx: CtxAgente = {
    base, escritos: new Set(), comandos: [], cmds, emit, sliceIdx,
    alvos: t.arquivos_alvo, exes: exesDe(cmds),
    falhasCmd: 0, falhasAmbiente: 0, tokensIn: 0, tokensOut: 0, tokensCache: 0, tocouNoTeste: 0,
    ultimaVerificacaoOk: null, signal,
    ignoreCache: new Map(),
    diffsPendentes: [],
    paralela: ondaOpts?.paralela,
    reservasOnda: ondaOpts?.reservasOnda,
  };
  const fim = (ok: boolean, motivo: string, semMudancas = false) => ({
    escritos: [...ctx.escritos], comandos: ctx.comandos, ok, motivo, semMudancas,
    iteracoes: ctx.falhasCmd, passouDePrimeira: ok && ctx.falhasCmd === 0,
    tocouNoTeste: ctx.tocouNoTeste, falhasAmbiente: ctx.falhasAmbiente,
    tokensIn: ctx.tokensIn, tokensOut: ctx.tokensOut, tokensCache: ctx.tokensCache ?? 0,
  });
  const opts = {
    signal,
    onProgresso: (tokens: number) => emit({ t: "gerando", slice: sliceIdx, tokens }),
    onTentativa: (n: number, motivo: string) => emit({ t: "log", texto: `[T${sliceIdx}] ${motivo} -> tentativa ${n}` }),
  };
  const messages: Msg[] = [{ role: "user", content: user }];
  try {
    try {
    for (let turno = 0; turno < MAX_TURNS; turno++) {
      if (signal?.aborted) throw new CanceladoError();
      // G3/S2: pausa entre turnos e instrucoes do usuario, sempre no INICIO do turno (inclusive o 0).
      if (caixa?.pausada()) {
        emit({ t: "pausa", slice: sliceIdx, estado: "pausada" });
        const r = await caixa.esperar();
        emit({ t: "pausa", slice: sliceIdx, estado: "retomada", ...(r === "teto" ? { motivo: `teto de ${Math.round(PAUSA_MAX_MS / 60000)} min` } : {}) });
      }
      const ins = caixa?.tomar() ?? [];
      if (ins.length) {
        ctx.instruidoUsuario = true;
        const instr = "INSTRUCAO DO USUARIO: " + ins.join("\n");
        const ultima = messages[messages.length - 1];
        if (typeof ultima.content === "string") ultima.content = ultima.content + "\n\n" + instr;
        else ultima.content = [...(ultima.content as any[]), { type: "text", text: instr }];
        for (const i of ins) emit({ t: "instrucao", slice: sliceIdx, texto: i });
      }
      const { blocos, stop, usage } = await msgFn(sys, messages, FERRAMENTAS, opts);
      if (usage) {
        ctx.tokensIn += Number(usage.in ?? 0);
        ctx.tokensOut += Number(usage.out ?? 0);
        ctx.tokensCache = (ctx.tokensCache ?? 0) + Number(usage.cache ?? 0);
      }
      messages.push({ role: "assistant", content: blocos });
      const usos = blocos.filter((b: any) => b?.type === "tool_use");
      if (stop !== "tool_use" || usos.length === 0) {
        if (ctx.escritos.size) return fim(true, "");
        // nada escrito: so conta como ok se a ultima verificacao rodada passou (trabalho ja feito antes)
        if (ctx.ultimaVerificacaoOk) return fim(true, "", true);
        return fim(false, "nenhum arquivo escrito");
      }
      const resultados = await executarLoteTools(ctx, usos);
      messages.push({ role: "user", content: resultados });
    }
    return fim(false, `teto de ${MAX_TURNS} turnos atingido`);
    } catch (e: any) {
      if (e instanceof CanceladoError || signal?.aborted) throw new CanceladoError();
      if (e instanceof AmbienteError) {
        e.tokensIn = ctx.tokensIn;
        e.tokensOut = ctx.tokensOut;
        e.tokensCache = ctx.tokensCache ?? 0;
        throw e;
      } // custo da slice nao some
      return fim(false, `erro: ${String(e?.message ?? e).slice(0, 120)}`);
    }
  } finally {
    // Garante que todo diff disparado em background foi emitido antes de fechar a slice / rodar o gate.
    if (ctx.diffsPendentes?.length) await Promise.allSettled(ctx.diffsPendentes);
    // G3/S2: instrucao que chegou depois do ultimo turno nao entra em lugar nenhum: emite como descartada.
    if (caixa) for (const t of caixa.tomar()) emit({ t: "instrucao", slice: sliceIdx, texto: t, descartada: true });
  }
}

// win32 e' case-insensitive
function mesmaCwd(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

// Constroi o mapa de dependencias efetivas (1-based) de um plano:
// - `depende_de` explicito;
// - slice com `arquivos_alvo: []` e' barreira serial (depende de todas < i, e todas > i dependem dela);
// - slices j < i que compartilham algum `arquivos_alvo` (normalizado) serializam j -> i (a menos que j dependa de i).
export function dependenciasDe(plano: { arquivos_alvo?: string[]; depende_de?: number[] }[]): Map<number, Set<number>> {
  const n = plano.length;
  const deps = new Map<number, Set<number>>();
  const alvos = new Map<number, Set<string>>();
  for (let i = 1; i <= n; i++) {
    deps.set(i, new Set(plano[i - 1].depende_de ?? []));
    alvos.set(i, new Set((plano[i - 1].arquivos_alvo ?? []).map(chaveAlvo).filter(Boolean)));
  }
  for (let i = 1; i <= n; i++) {
    if (alvos.get(i)!.size === 0) {
      for (let j = 1; j < i; j++) deps.get(i)!.add(j);
      for (let k = i + 1; k <= n; k++) deps.get(k)!.add(i);
    }
  }
  for (let i = 1; i <= n; i++) {
    const ai = alvos.get(i)!;
    if (ai.size === 0) continue;
    for (let j = 1; j < i; j++) {
      const aj = alvos.get(j)!;
      if (aj.size === 0) continue;
      let colide = false;
      for (const a of ai) if (aj.has(a)) { colide = true; break; }
      if (colide && !deps.get(j)!.has(i)) deps.get(i)!.add(j);
    }
  }
  return deps;
}

// Valida indices de `depende_de` (1..N, sem auto-dependencia) e recusa ciclos no grafo efetivo.
export function validarPlano(plano: Tarefa[]): void {
  const n = plano.length;
  for (let i = 1; i <= n; i++) {
    for (const d of plano[i - 1].depende_de ?? []) {
      if (!Number.isInteger(d) || d < 1 || d > n || d === i) {
        throw new Error(`depende_de invalido na slice S${i}: ${d} (esperado inteiro entre 1 e ${n}, diferente de ${i})`);
      }
    }
  }
  const deps = dependenciasDe(plano);
  const feitas = new Set<number>();
  while (feitas.size < n) {
    let avancou = false;
    for (let i = 1; i <= n; i++) {
      if (feitas.has(i)) continue;
      let pronta = true;
      for (const d of deps.get(i)!) if (!feitas.has(d)) { pronta = false; break; }
      if (pronta) { feitas.add(i); avancou = true; }
    }
    if (!avancou) {
      const presas = [];
      for (let i = 1; i <= n; i++) if (!feitas.has(i)) presas.push("S" + i);
      throw new Error(`ciclo em depende_de envolvendo slices: ${presas.join(", ")}`);
    }
  }
}

// Agrupa slices 1..N em ondas paralelas seguras (cada onda e' um array de indices 1-based).
// Slices na mesma onda tem todas as dependencias concluidas e arquivos_alvo nao-vazios mutuamente disjuntos.
export function planejarOndas(plano: Tarefa[]): number[][] {
  validarPlano(plano);
  const n = plano.length;
  const deps = dependenciasDe(plano);
  const alvos = new Map<number, Set<string>>();
  for (let i = 1; i <= n; i++) {
    alvos.set(i, new Set((plano[i - 1].arquivos_alvo ?? []).map(chaveAlvo).filter(Boolean)));
  }
  const feitas = new Set<number>();
  const ondas: number[][] = [];
  while (feitas.size < n) {
    const prontas: number[] = [];
    for (let i = 1; i <= n; i++) {
      if (feitas.has(i)) continue;
      let ok = true;
      for (const d of deps.get(i)!) if (!feitas.has(d)) { ok = false; break; }
      if (ok) prontas.push(i);
    }
    const onda: number[] = [];
    const usadosNaOnda = new Set<string>();
    for (const idx of prontas) {
      const a = alvos.get(idx)!;
      if (a.size === 0) {
        if (onda.length === 0) { onda.push(idx); break; }
        continue;
      }
      let colide = false;
      for (const arq of a) if (usadosNaOnda.has(arq)) { colide = true; break; }
      if (colide) continue;
      onda.push(idx);
      for (const arq of a) usadosNaOnda.add(arq);
    }
    ondas.push(onda);
    for (const idx of onda) feitas.add(idx);
  }
  return ondas;
}

// Run MORTA = mesma feature+cwd, sem painel, pid morto (sem pid = run antiga = morta).
// slices = indices 1-based ja' ok com a mesma tarefa cujas dependencias no DAG tambem estao ok; [] = achou mas nada a pular.
export function acharRunMorta(
  runs: Map<string, Evento[]>, cwd: string, feature: string,
  plano: { tarefa: string; arquivos_alvo?: string[]; depende_de?: number[] }[], vivo: (pid: number) => boolean,
): { de: string; slices: number[] } | null {
  let morta: { id: string; evs: Evento[]; ts: number } | null = null;
  for (const [id, evs] of runs) {
    const run = evs.find((e) => e.t === "run");
    if (!run || run.t !== "run") continue;
    if (run.feature !== feature || !mesmaCwd(run.cwd, cwd)) continue;
    if (evs.some((e) => e.t === "painel")) continue;
    if (typeof run.pid === "number" && vivo(run.pid)) continue;
    const ts = run.ts ?? 0;
    if (!morta || ts > morta.ts) morta = { id, evs, ts };
  }
  if (!morta) return null;
  const okDireto = new Set<number>();
  for (let i = 0; i < plano.length; i++) {
    const ev = [...morta.evs].reverse().find((e) => e.t === "slice" && e.idx === i + 1);
    if (ev && ev.t === "slice" && ev.status === "ok" && ev.tarefa === plano[i].tarefa) okDireto.add(i + 1);
  }
  const deps = dependenciasDe(plano);
  const aprovadas = new Set<number>();
  let mudou = true;
  while (mudou) {
    mudou = false;
    for (const idx of okDireto) {
      if (aprovadas.has(idx)) continue;
      let depsOk = true;
      for (const d of deps.get(idx) ?? []) if (!aprovadas.has(d)) { depsOk = false; break; }
      if (depsOk) { aprovadas.add(idx); mudou = true; }
    }
  }
  const slices = [...aprovadas].sort((a, b) => a - b);
  return { de: morta.id, slices };
}

export function marcarInterrompida(dir: string, id: string, novo: string): void {
  const ev: Evento = { t: "painel", status: "INTERROMPIDA", branch: "", linhas: ["retomada por " + novo], ts: Date.now() };
  try { appendFileSync(path.join(dir, id + ".jsonl"), JSON.stringify(ev) + "\n"); } catch {}
}

export type Resultado = {
  tarefa: string; ok: boolean; escritos: string[]; comandos: string[]; motivo: string;
  iteracoes: number; passouDePrimeira: boolean; tocouNoTeste: number; falhasAmbiente: number; tokensIn: number; tokensOut: number; tokensCache?: number;
};

// Executa o plano em ONDAS PARALELAS (DAG por arquivos_alvo disjuntos + depende_de; [] e' barreira serial).
// Emite "fila" pra todas de saida. Dentro da onda roda ate CONCORRENCIA agentes em paralelo com escrita isolada.
// Em falha normal de uma slice, espera irmas da mesma onda terminarem e pula ondas seguintes; em AmbienteError ou
// cancelamento aborta imediatamente as irmas em voo.
export async function construir(
  cwd: string, feature: string, plano: Tarefa[], emit: Emitir, cmds: string[], signal?: AbortSignal,
  msgFn: MensagemFn = mensagemReal, caixaDe?: (sliceIdx: number) => CaixaSlice, retomada?: { de: string; slices: number[] },
): Promise<{ escritos: string[]; rejeitados: string[]; resultados: Resultado[]; cancelado: boolean; ambiente?: AmbienteError }> {
  const ondas = planejarOndas(plano);
  const base = path.resolve(cwd);
  const escritos: string[] = [];
  const rejeitados: string[] = [];
  const resultadosPorIdx = new Map<number, Resultado>();
  const emitMetrica = (m: EventoMetrica) => emit(m as unknown as Evento);
  const listarResultados = () => [...resultadosPorIdx.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => r);
  const pularOndas = (deOnda: number, motivo: string) => {
    const rest: number[] = [];
    for (let o = deOnda; o < ondas.length; o++) rest.push(...ondas[o]);
    rest.sort((a, b) => a - b);
    for (const sliceIdx of rest) {
      emit({ t: "slice", idx: sliceIdx, total: plano.length, tarefa: plano[sliceIdx - 1].tarefa, status: "pulada", motivo });
    }
  };
  for (let idx = 0; idx < plano.length; idx++) {
    emit({ t: "slice", idx: idx + 1, total: plano.length, tarefa: plano[idx].tarefa, status: "fila" });
  }
  for (let o = 0; o < ondas.length; o++) {
    const onda = ondas[o];
    const paralela = onda.length > 1;
    const reservasOnda = new Map<string, number>();
    if (paralela) {
      for (const sliceIdx of onda) {
        for (const a of plano[sliceIdx - 1].arquivos_alvo) {
          const k = chaveAlvo(a);
          if (k) reservasOnda.set(k, sliceIdx);
        }
      }
      emit({ t: "log", texto: `ONDA ${o + 1}/${ondas.length}: S${onda.join(", S")} em paralelo` });
    }
    const ctrlOnda = new AbortController();
    const propagarAbort = () => ctrlOnda.abort();
    if (signal?.aborted) ctrlOnda.abort();
    else signal?.addEventListener("abort", propagarAbort, { once: true });

    let erroAmbiente: AmbienteError | undefined;
    let canceladoOnda = false;
    let falhouNormal: number | null = null;

    try {
      await mapearConcorrente(onda, CONCORRENCIA, async (sliceIdx) => {
        const t = plano[sliceIdx - 1];
        const inicio = Date.now();
        if (retomada?.slices.includes(sliceIdx)) {
          const motivo = "retomada de " + retomada.de;
          emit({ t: "slice", idx: sliceIdx, total: plano.length, tarefa: t.tarefa, status: "ok", escritos: [], comandos: [], motivo, ms: 0 });
          resultadosPorIdx.set(sliceIdx, {
            tarefa: t.tarefa, ok: true, escritos: [], comandos: [], motivo: "",
            iteracoes: 0, passouDePrimeira: false, tocouNoTeste: 0, falhasAmbiente: 0, tokensIn: 0, tokensOut: 0, tokensCache: 0,
          });
          emitMetrica({
            t: "metrica", slice: sliceIdx, iteracoes: 0, passouDePrimeira: false, tocouNoTeste: 0, falhasAmbiente: 0,
            tokensIn: 0, tokensOut: 0, tokensCache: 0, custoUSD: 0, ms: 0,
          });
          return;
        }
        if (ctrlOnda.signal.aborted) {
          if (erroAmbiente) {
            emit({ t: "slice", idx: sliceIdx, total: plano.length, tarefa: t.tarefa, status: "pulada", motivo: "falha de ambiente" });
          } else {
            canceladoOnda = true;
            emit({ t: "slice", idx: sliceIdx, total: plano.length, tarefa: t.tarefa, status: "incompleta", motivo: "cancelado", ms: 0 });
          }
          return;
        }
        emit({ t: "slice", idx: sliceIdx, total: plano.length, tarefa: t.tarefa, status: "rodando" });
        let r;
        try {
          r = await agente(
            base, feature, t, emit, sliceIdx, cmds, msgFn, ctrlOnda.signal, caixaDe?.(sliceIdx),
            paralela ? { paralela: true, reservasOnda } : undefined,
          );
        } catch (e) {
          if (e instanceof AmbienteError) {
            const ms = Date.now() - inicio;
            if (!erroAmbiente) erroAmbiente = e;
            ctrlOnda.abort();
            emit({ t: "slice", idx: sliceIdx, total: plano.length, tarefa: t.tarefa, status: "incompleta", motivo: "falha de ambiente: " + e.cmd, ms });
            emitMetrica({
              t: "metrica", slice: sliceIdx, iteracoes: 0, passouDePrimeira: false, tocouNoTeste: 0, falhasAmbiente: 1,
              tokensIn: e.tokensIn, tokensOut: e.tokensOut, tokensCache: e.tokensCache,
              custoUSD: custoUSD(e.tokensIn, e.tokensOut, undefined, undefined, e.tokensCache), ms,
            });
            rejeitados.push(`${t.tarefa} (falha de ambiente: ${e.cmd})`);
            return;
          }
          // ponytail: tokens da slice cancelada nao entram na metrica; cancelar e' raro
          if (erroAmbiente && !signal?.aborted) {
            emit({ t: "slice", idx: sliceIdx, total: plano.length, tarefa: t.tarefa, status: "pulada", motivo: "falha de ambiente" });
          } else {
            canceladoOnda = true;
            emit({ t: "slice", idx: sliceIdx, total: plano.length, tarefa: t.tarefa, status: "incompleta", motivo: "cancelado", ms: Date.now() - inicio });
          }
          return;
        }
        escritos.push(...r.escritos);
        if (!r.ok) {
          rejeitados.push(`${t.tarefa} (${r.motivo})`);
          if (falhouNormal === null || sliceIdx < falhouNormal) falhouNormal = sliceIdx;
        }
        const res: Resultado = {
          tarefa: t.tarefa, ok: r.ok, escritos: r.escritos, comandos: r.comandos, motivo: r.motivo,
          iteracoes: r.iteracoes, passouDePrimeira: r.passouDePrimeira, tocouNoTeste: r.tocouNoTeste, falhasAmbiente: r.falhasAmbiente,
          tokensIn: r.tokensIn, tokensOut: r.tokensOut, tokensCache: r.tokensCache,
        };
        resultadosPorIdx.set(sliceIdx, res);
        const ms = Date.now() - inicio;
        emit({
          t: "slice", idx: sliceIdx, total: plano.length, tarefa: t.tarefa,
          status: r.ok ? "ok" : "incompleta", escritos: r.escritos, comandos: r.comandos, motivo: r.motivo, ms,
          semMudancas: r.semMudancas || undefined,
        });
        emitMetrica({
          t: "metrica", slice: sliceIdx, iteracoes: res.iteracoes, passouDePrimeira: res.passouDePrimeira,
          tocouNoTeste: res.tocouNoTeste, falhasAmbiente: res.falhasAmbiente, tokensIn: res.tokensIn, tokensOut: res.tokensOut,
          tokensCache: res.tokensCache, custoUSD: custoUSD(res.tokensIn, res.tokensOut, undefined, undefined, res.tokensCache), ms,
        });
      });
    } finally {
      signal?.removeEventListener("abort", propagarAbort);
    }

    if (signal?.aborted || (canceladoOnda && !erroAmbiente)) {
      pularOndas(o + 1, "run cancelada");
      return { escritos, rejeitados, resultados: listarResultados(), cancelado: true };
    }
    if (erroAmbiente) {
      pularOndas(o + 1, "falha de ambiente");
      return { escritos, rejeitados, resultados: listarResultados(), cancelado: false, ambiente: erroAmbiente };
    }
    if (falhouNormal !== null) {
      pularOndas(o + 1, `slice ${falhouNormal} falhou`);
      break;
    }
  }
  return { escritos, rejeitados, resultados: listarResultados(), cancelado: false };
}

// Gate deterministico: roda os comandos resolvidos por-projeto em serie contra o cwd; qualquer exit != 0
// falha e para ali (fail-closed). Sem reparo interno: a saida volta pro orquestrador (GATE-FAILED) decidir.
// cmds/tentativa injetaveis pro selftest.
export async function gate(
  cwd: string, emit: Emitir, cmds: string[] = [], tentativa = 0, signal?: AbortSignal,
): Promise<{ ok: boolean; cmd: string; saida: string; rodou: boolean; ambiente: boolean }> {
  for (const cmd of cmds) {
    emit({ t: "gate", cmd, status: "rodando", tentativa: tentativa || undefined });
    // ponytail: cancelamento no gate vira falha comum (como antes); o rodar ja checa signal.aborted
    const r = await rodarShell(cmd, cwd, signal, GATE_TIMEOUT).catch(() => ({ code: "cancelado", saida: "cancelado", timeout: false }));
    if (r.code === 0) { emit({ t: "gate", cmd, status: "ok", tentativa: tentativa || undefined, saida: r.saida }); continue; }
    emit({ t: "gate", cmd, status: "falha", tentativa: tentativa || undefined, saida: r.saida });
    return { ok: false, cmd, saida: r.saida, rodou: true, ambiente: ehFalhaAmbiente(r.saida) };
  }
  return { ok: true, cmd: "", saida: "", rodou: cmds.length > 0, ambiente: false };
}

export async function commit(cwd: string, feature: string, emit: Emitir): Promise<void> {
  await ensureIdentity(cwd);
  await git(cwd, ["add", "-A"]);
  await git(cwd, ["commit", "-m", "feat: " + feature]);
  emit({ t: "fase", nome: "commit", info: "commit local feito" });
}
