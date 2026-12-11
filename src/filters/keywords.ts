/** Filtr „slowa”: tanie dopasowanie słów w nadawcy, temacie i treści. */
import { ConfigError, type Filter, type Item, type Verdict } from "../types.ts";
import { onlyKeys } from "../validate.ts";

export interface KeywordConfig {
  od: string[];
  temat: string[];
  slowa: string[];
  pomin: string[];
}

const LISTS = ["od", "temat", "slowa", "pomin"] as const;

/** Małe litery, bez polskich znaków i innych diakrytyków. */
export function normalize(text: string): string {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replaceAll(
    "ł",
    "l",
  );
}

export function parseKeywordFilter(
  raw: Record<string, unknown>,
): KeywordFilter {
  onlyKeys(raw, [...LISTS], "filtr slowa");
  const config = {} as KeywordConfig;
  for (const name of LISTS) {
    const value = raw[name] ?? [];
    if (
      !Array.isArray(value) ||
      value.some((v) => typeof v !== "string" || !v.trim())
    ) {
      throw new ConfigError(
        `filtr slowa: ${name} musi być listą niepustych napisów`,
      );
    }
    config[name] = value.map((v) => normalize(v.trim()));
  }
  if (
    !config.od.length && !config.temat.length && !config.slowa.length &&
    !config.pomin.length
  ) {
    throw new ConfigError(
      "filtr slowa: podaj co najmniej jedną listę (od, temat, slowa, pomin)",
    );
  }
  return new KeywordFilter(config);
}

/** W obrębie listy wystarczy jedno trafienie; wszystkie niepuste listy muszą trafić. */
export class KeywordFilter implements Filter {
  readonly cost = 1;

  constructor(private readonly config: KeywordConfig) {}

  check(item: Item): Promise<Verdict> {
    const from = normalize(
      `${item.fields.od ?? ""} ${item.fields.od_adres ?? ""}`,
    );
    const subject = normalize(item.fields.temat ?? "");
    const body = normalize(item.text);
    const any = (list: string[], text: string) =>
      list.find((w) => text.includes(w));
    const skip = any(this.config.pomin, `${from} ${subject}`);
    if (skip) {
      return Promise.resolve({
        pass: false,
        label: `slowa: pominięte („${skip}”)`,
      });
    }
    const checks: [string, string[], string][] = [
      ["od", this.config.od, from],
      ["temat", this.config.temat, subject],
      ["slowa", this.config.slowa, `${subject}\n${body}`],
    ];
    const hits: string[] = [];
    for (const [name, list, text] of checks) {
      if (!list.length) continue;
      const hit = any(list, text);
      if (!hit) {
        return Promise.resolve({
          pass: false,
          label: `slowa: brak trafienia w ${name}`,
          usedText: name === "slowa",
        });
      }
      hits.push(`${name}: „${hit}”`);
    }
    return Promise.resolve({
      pass: true,
      label: `slowa: ${hits.join(", ") || "bez wykluczeń"}`,
    });
  }
}
