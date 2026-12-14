// Spec de eficiencia (CA-1, CA-2): preflight paralelo com ordem deterministica + cache por Tree SHA sobrevivendo a commit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { preflight, preflightCacheado, limparCachePreflight, assinaturaArvore } from "../dist/swarm.js";

const nodeCmd = (code: string) => `"${process.execPath}" -e "${code.replace(/"/g, '\\"')}"`;

async function repoTmp(prefixo: string): Promise<string> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), prefixo));
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "t@local"], { cwd });
  execFileSync("git", ["config", "user.name", "Teste"], { cwd });
  writeFileSync(path.join(cwd, "a.txt"), "v1\n");
  execFileSync("git", ["add", "-A"], { cwd });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd });
  return cwd;
}

test("preflight roda comandos em paralelo preservando a ordem original (CA-1)", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "pf-par-"));
  const cmds = [
    nodeCmd("setTimeout(()=>process.exit(0), 400) // c1"),
    nodeCmd("setTimeout(()=>process.exit(1), 400) // c2"),
    nodeCmd("setTimeout(()=>process.exit(0), 400) // c3"),
  ];
  const t0 = Date.now();
  const pf = await preflight(cwd, cmds.slice(0, 2), cmds.slice(2), {});
  const dt = Date.now() - t0;
  assert.equal(pf.ok, true);
  assert.deepEqual(pf.itens.map((i) => i.classe), ["ok", "esperada", "ok"], "ordem preservada");
  assert.ok(dt < 1050, `esperava execucao paralela (<1050ms), levou ${dt}ms`);
});

test("preflightCacheado sobrevive ao git commit da spec e invalida ao editar arquivo ou expirar TTL (CA-2)", async () => {
  limparCachePreflight();
  const cwd = await repoTmp("pf-cache-");
  const contador = path.join(os.tmpdir(), `pf-count-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  writeFileSync(contador, "");
  // Cria arquivo de teste untracked (como no passo 5 da skill antes do commit)
  writeFileSync(path.join(cwd, "spec.test.js"), "// spec\n");
  const cmd = nodeCmd(`require('fs').appendFileSync(${JSON.stringify(contador)}, 'x'); process.exit(0)`);

  let relogio = 10_000;
  const r1 = await preflightCacheado(cwd, [cmd], [], {}, undefined, 10_000, () => relogio);
  assert.equal(r1.ok, true);
  assert.equal(r1.cacheHit, false);
  assert.equal(readFileSync(contador, "utf8").length, 1);

  const shaAntes = await assinaturaArvore(cwd);
  // Faz o commit `test: spec` exatamente como o planejador faz entre doctor_orchestra e executar_orchestra
  execFileSync("git", ["add", "-A"], { cwd });
  execFileSync("git", ["commit", "-q", "-m", "test: spec"], { cwd });
  const shaDepois = await assinaturaArvore(cwd);
  assert.equal(shaAntes, shaDepois, "Tree SHA identico antes e depois do commit");

  relogio += 5_000;
  const r2 = await preflightCacheado(cwd, [cmd], [], {}, undefined, 10_000, () => relogio);
  assert.equal(r2.ok, true);
  assert.equal(r2.cacheHit, true, "cache hit apos commit sem mudar arquivos");
  assert.equal(readFileSync(contador, "utf8").length, 1, "zero spawns no cache hit");

  // Expira TTL de 10 min
  relogio += 10 * 60_000 + 1;
  const r3 = await preflightCacheado(cwd, [cmd], [], {}, undefined, 10_000, () => relogio);
  assert.equal(r3.cacheHit, false, "TTL expirado invalida cache");
  assert.equal(readFileSync(contador, "utf8").length, 2);

  // Editar 1 byte invalida cache imediatamente
  writeFileSync(path.join(cwd, "a.txt"), "v2\n");
  relogio += 1_000;
  const r4 = await preflightCacheado(cwd, [cmd], [], {}, undefined, 10_000, () => relogio);
  assert.equal(r4.cacheHit, false, "mudanca no arquivo invalida cache");
  assert.equal(readFileSync(contador, "utf8").length, 3);
});

test("preflightCacheado nunca cacheia resultado falho (AMBIENTE ou RECUSADO) (CA-2)", async () => {
  limparCachePreflight();
  const cwd = await repoTmp("pf-nocache-");
  const r1 = await preflightCacheado(cwd, ["comando-que-nao-existe-xyz"], [], {});
  assert.equal(r1.ok, false);
  assert.equal(r1.cacheHit, false);
  const r2 = await preflightCacheado(cwd, ["comando-que-nao-existe-xyz"], [], {});
  assert.equal(r2.ok, false);
  assert.equal(r2.cacheHit, false);
});
