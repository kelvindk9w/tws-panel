/**
 * Teto de memória do Stalwart (PAAS_MAIL_MEMORY_LIMIT): leitura do valor, argumentos do Docker e decisão do update.
 * Motivo: falhas de "memória sem limite" (CVE-2025-61600 no IMAP) faziam o servidor de e-mail consumir a RAM da VPS
 * inteira; com o teto, o pior caso é o Stalwart reiniciado pelo Docker.
 */
import { describe, expect, it } from "vitest";
import {
  MAIL_MEMORY_LIMIT_DEFAULT_MB,
  MAIL_MEMORY_LIMIT_MAX_MB,
  MAIL_MEMORY_LIMIT_MIN_MB,
  memoryLimitArgs,
  memoryLimitPlan,
  parseMailMemoryLimit,
  parseMemoryInspect,
} from "../src/memory-limit.js";

describe("parseMailMemoryLimit — valores aceitos", () => {
  it("vazio, ausente ou só espaços = padrão de 1 GiB, sem aviso", () => {
    expect(MAIL_MEMORY_LIMIT_DEFAULT_MB).toBe(1024);
    for (const raw of [undefined, "", "   "]) {
      expect(parseMailMemoryLimit(raw)).toEqual({ limitMb: 1024 });
    }
  });

  it("aceita megabytes e gigabytes em várias grafias, maiúsculas e minúsculas", () => {
    expect(parseMailMemoryLimit("768m")).toEqual({ limitMb: 768 });
    expect(parseMailMemoryLimit("768MB")).toEqual({ limitMb: 768 });
    expect(parseMailMemoryLimit("768 MiB")).toEqual({ limitMb: 768 });
    expect(parseMailMemoryLimit("1g")).toEqual({ limitMb: 1024 });
    expect(parseMailMemoryLimit("2G")).toEqual({ limitMb: 2048 });
    expect(parseMailMemoryLimit("2gb")).toEqual({ limitMb: 2048 });
    expect(parseMailMemoryLimit("2Gi")).toEqual({ limitMb: 2048 });
    expect(parseMailMemoryLimit("1GiB")).toEqual({ limitMb: 1024 });
    expect(parseMailMemoryLimit("512mi")).toEqual({ limitMb: 512 });
  });

  it("aceita decimal com ponto ou vírgula (arredonda para MiB inteiro)", () => {
    expect(parseMailMemoryLimit("1.5g")).toEqual({ limitMb: 1536 });
    expect(parseMailMemoryLimit("1,5g")).toEqual({ limitMb: 1536 });
    expect(parseMailMemoryLimit("0.75g")).toEqual({ limitMb: 768 });
  });

  it('"0" e "off" desligam o teto', () => {
    expect(parseMailMemoryLimit("0")).toEqual({ limitMb: null });
    expect(parseMailMemoryLimit("off")).toEqual({ limitMb: null });
    expect(parseMailMemoryLimit(" OFF ")).toEqual({ limitMb: null });
  });

  it("limites exatos da faixa passam sem aviso", () => {
    expect(parseMailMemoryLimit(`${MAIL_MEMORY_LIMIT_MIN_MB}m`)).toEqual({ limitMb: 256 });
    expect(parseMailMemoryLimit("64g")).toEqual({ limitMb: MAIL_MEMORY_LIMIT_MAX_MB });
  });
});

describe("parseMailMemoryLimit — valores inválidos nunca impedem a subida", () => {
  it("número sem unidade é recusado (para o Docker seria byte): padrão com aviso", () => {
    const r = parseMailMemoryLimit("1024");
    expect(r.limitMb).toBe(1024);
    expect(r.warning).toMatch(/PAAS_MAIL_MEMORY_LIMIT="1024" não é um tamanho válido.*usando o padrão \(1024m\)/);
  });

  it("texto, unidade desconhecida, negativo e formato estranho: padrão com aviso", () => {
    for (const raw of ["muito", "1t", "1kb", "-1g", "1g2", "g", "1..5g", "1.2345g", "10000000m", "on"]) {
      const r = parseMailMemoryLimit(raw);
      expect(r.limitMb, raw).toBe(MAIL_MEMORY_LIMIT_DEFAULT_MB);
      expect(r.warning, raw).toContain("não é um tamanho válido");
    }
  });

  it("abaixo do mínimo vai para 256m; acima do máximo vai para 64g; os dois com aviso", () => {
    const low = parseMailMemoryLimit("100m");
    expect(low.limitMb).toBe(256);
    expect(low.warning).toMatch(/fora da faixa de 256m a 65536m: usando 256m/);
    const tiny = parseMailMemoryLimit("0.1g");
    expect(tiny.limitMb).toBe(256);
    const high = parseMailMemoryLimit("100g");
    expect(high.limitMb).toBe(65536);
    expect(high.warning).toMatch(/usando 65536m/);
    expect(parseMailMemoryLimit("255m").limitMb).toBe(256);
  });

  it("o aviso usa o nome da variável recebido", () => {
    expect(parseMailMemoryLimit("x", "OUTRA").warning).toMatch(/^OUTRA="x"/);
  });
});

describe("memoryLimitArgs", () => {
  it("teto em memória e swap iguais (sem swap além do teto); sem teto, nenhum argumento", () => {
    expect(memoryLimitArgs(1024)).toEqual(["--memory", "1024m", "--memory-swap", "1024m"]);
    expect(memoryLimitArgs(null)).toEqual([]);
  });
});

describe("memoryLimitPlan — o que fazer com o container existente", () => {
  const GiB = 1024 * 1024 * 1024;
  it("já com o teto pedido (memória e swap): nada", () => {
    expect(memoryLimitPlan(`${GiB}|${GiB}\n`, 1024)).toBe("unchanged");
  });

  it("kernel sem controle de swap: o Docker grava swap -1 e limita só a memória — conta como teto aplicado", () => {
    expect(memoryLimitPlan(`${GiB}|-1`, 1024)).toBe("unchanged");
  });

  it("sem teto (instalação antiga), outro teto, swap diferente ou kernel sem controle de memória (0|-1): update", () => {
    expect(memoryLimitPlan("0|0", 1024)).toBe("update");
    expect(memoryLimitPlan("0|-1", 1024)).toBe("update");
    expect(memoryLimitPlan(`${GiB / 2}|${GiB / 2}`, 1024)).toBe("update");
    expect(memoryLimitPlan(`${GiB / 2}|-1`, 1024)).toBe("update");
    expect(memoryLimitPlan(`${GiB}|${2 * GiB}`, 1024)).toBe("update");
  });

  it("pedido sem teto: container sem limite fica; com limite, o Docker não tira (kept)", () => {
    expect(memoryLimitPlan("0|0", null)).toBe("unchanged");
    expect(memoryLimitPlan(`${GiB}|${GiB}`, null)).toBe("kept");
  });

  it("saída fora do formato: null (quem chama trata como erro)", () => {
    for (const out of ["", "abc", "1|", "|1", "1|2|3", "<no value>|0"]) {
      expect(memoryLimitPlan(out, 1024), out).toBeNull();
    }
  });
});

describe("parseMemoryInspect", () => {
  it("lê memória e swap (swap -1 = sem controle); formato estranho = null", () => {
    expect(parseMemoryInspect(" 1073741824|-1\n")).toEqual({ memory: 1073741824, swap: -1 });
    expect(parseMemoryInspect("0|0")).toEqual({ memory: 0, swap: 0 });
    expect(parseMemoryInspect("-1|0")).toBeNull();
    expect(parseMemoryInspect("")).toBeNull();
  });
});
