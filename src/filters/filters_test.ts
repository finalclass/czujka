import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { buildFilter, runChain } from "./filter.ts";
import { JEV_URL, RETRY_DELAYS } from "./jev.ts";
import { ConfigError, type FilterDeps } from "../types.ts";
import { item } from "../testing/fakes.ts";

const secret = (key: string) =>
  key === "fc.jev.api_key"
    ? Promise.resolve("klucz-jev")
    : Promise.reject(new Error("brak"));

function jevDeps(
  responses: (() => Response | Promise<Response>)[],
  sleeps: number[] = [],
) {
  const requests: Request[] = [];
  let now = 0;
  const deps: FilterDeps = {
    secret,
    sleep: (ms) => {
      sleeps.push(ms);
      now += ms;
      return Promise.resolve();
    },
    now: () => now,
    fetch: (input, init) => {
      requests.push(new Request(input as string, init));
      const next = responses.shift();
      if (!next) throw new Error("brak odpowiedzi");
      return Promise.resolve(next());
    },
  };
  return { deps, requests, sleeps, advance: (ms: number) => (now += ms) };
}

const score = (noul: number) => () =>
  Response.json({ answers: { match: { noul } } });

Deno.test("slowa: bez polskich znaków, OR w liście, AND między listami, pomin", async () => {
  const f = buildFilter({
    typ: "slowa",
    od: ["parafia"],
    slowa: ["ogłoszenia", "zbiorka"],
    pomin: ["newsletter"],
  }, { secret });
  const from = { od: "Parafia <biuro@parafia.example>" };
  const ok = await f.check({
    ...item(1, "OGLOSZENIA na niedzielę"),
    fields: { ...from, temat: "OGLOSZENIA" },
  });
  assert(ok.pass, ok.label);
  const body = await f.check({
    ref: "UID 2",
    fields: { ...from, temat: "x" },
    text: "Zbiórka żywności",
  });
  assert(body.pass);
  const wrongSender = await f.check(item(3, "Ogłoszenia"));
  assertEquals(wrongSender.pass, false);
  const skipped = await f.check({
    ref: "UID 4",
    fields: { ...from, temat: "Newsletter: ogłoszenia" },
    text: "",
  });
  assertEquals(skipped.pass, false);
  assertStringIncludes(skipped.label, "pominięte");
});

Deno.test("slowa i jev: walidacja konfiguracji", () => {
  assertThrows(() => buildFilter({ typ: "slowa" }, { secret }), ConfigError);
  assertThrows(
    () => buildFilter({ typ: "slowa", slowo: ["x"] }, { secret }),
    ConfigError,
    "nieznane pole",
  );
  assertThrows(
    () => buildFilter({ typ: "jev", kryteria: "x", prog: 2 }, { secret }),
    ConfigError,
  );
  assertThrows(
    () => buildFilter({ typ: "nowy" }, { secret }),
    ConfigError,
    "nieznany typ",
  );
});

Deno.test("jev: wysyła pola i treść z kluczem w nagłówku, ocenia progiem", async () => {
  const t = jevDeps([score(0.8), score(0.2)]);
  const f = buildFilter({
    typ: "jev",
    kryteria: "Czy to ogłoszenie?",
    prog: 0.6,
  }, t.deps);
  const yes = await f.check(item(1, "Temat", "treść maila"));
  assertEquals(yes, { pass: true, label: "jev: 0.80 (próg 0.6)" });
  assertEquals((await f.check(item(2, "Inny"))).pass, false);
  const req = t.requests[0];
  assertEquals(req.url, JEV_URL);
  assertEquals(req.headers.get("authorization"), "Bearer klucz-jev");
  const body = await req.json();
  assertEquals(body.state.tresc, "treść maila");
  assertEquals(body.state.temat, "Temat");
  assertEquals(body.questions.match.type, "noul");
});

Deno.test("jev: ponawia przy 503 i 429, potem ocenia", async () => {
  const t = jevDeps([
    () => new Response("", { status: 503 }),
    () => new Response("", { status: 429 }),
    score(0.9),
  ]);
  const f = buildFilter({ typ: "jev", kryteria: "x" }, t.deps);
  assert((await f.check(item(1, "a"))).pass);
  assertEquals(t.sleeps, RETRY_DELAYS.slice(0, 2));
});

Deno.test("jev: 401 od razu niedostępny; awaria sieci po ok. 15 min; potem bez czekania", async () => {
  const auth = jevDeps([() => new Response("nie", { status: 401 })]);
  const v = await buildFilter({ typ: "jev", kryteria: "x" }, auth.deps).check(
    item(1, "a"),
  );
  assertEquals(v, {
    pass: true,
    unavailable: true,
    label: "jev: niedostępny (HTTP 401)",
  });
  assertEquals(auth.sleeps, []);

  const failing = () => {
    throw new TypeError("connection refused");
  };
  const net = jevDeps(Array(20).fill(failing));
  const f = buildFilter({ typ: "jev", kryteria: "x" }, net.deps);
  const down = await f.check(item(1, "a"));
  assert(down.pass && down.unavailable);
  assertEquals(down.label, "jev: niedostępny (błąd sieci)");
  const total = net.sleeps.reduce((a, b) => a + b, 0);
  assert(total >= 14 * 60_000 && total <= 16 * 60_000, `${total}`);
  const before = net.sleeps.length;
  assert((await f.check(item(2, "b"))).unavailable);
  assertEquals(net.sleeps.length, before, "przez 15 min bez ponowień");
  net.advance(16 * 60_000);
  await f.check(item(3, "c"));
  assert(net.sleeps.length > before, "po 15 min znów z ponowieniami");
});

Deno.test("łańcuch: tani filtr pierwszy; model nie jest pytany, gdy słowa odrzucą", async () => {
  const t = jevDeps([score(0.9)]);
  const filters = [
    buildFilter({ typ: "jev", kryteria: "x" }, t.deps),
    buildFilter({ typ: "slowa", temat: ["msza"] }, t.deps),
  ];
  const miss = await runChain(filters, item(1, "Faktura"));
  assertEquals(miss.pass, false);
  assertEquals(t.requests.length, 0);
  const hit = await runChain(filters, item(2, "Msza święta"));
  assert(hit.pass);
  assertEquals(hit.verdicts.map((v) => v.label.split(":")[0]), [
    "slowa",
    "jev",
  ]);
});
