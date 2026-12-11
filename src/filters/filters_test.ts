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
  assertEquals(yes, {
    pass: true,
    label: "jev: 0.80 (próg 0.6)",
    usedText: true,
    truncated: false,
  });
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
    label: "jev: niedostępny (HTTP 401)",
    note: "filtr był niedostępny, element przepuszczono bez pełnej oceny",
  });
  assertEquals(auth.sleeps, []);

  const failing = () => {
    throw new TypeError("connection refused");
  };
  const net = jevDeps(Array(20).fill(failing));
  const f = buildFilter({ typ: "jev", kryteria: "x" }, net.deps);
  const down = await f.check(item(1, "a"));
  assert(down.pass && down.note);
  assertEquals(down.label, "jev: niedostępny (błąd sieci)");
  const total = net.sleeps.reduce((a, b) => a + b, 0);
  assert(total >= 14 * 60_000 && total <= 16 * 60_000, `${total}`);
  const before = net.sleeps.length;
  assert((await f.check(item(2, "b"))).note);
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

Deno.test("łańcuch: nieczytelny element i błąd filtra przepuszczają z uwagą", async () => {
  const broken = { ...item(1, ""), problem: "nie udało się odczytać maila" };
  const throwing = {
    cost: 1,
    check: () => Promise.reject(new RangeError("Invalid code point")),
  };
  const a = await runChain([throwing], broken);
  assert(a.pass);
  assertStringIncludes(a.verdicts[0].note!, "nie udało się ocenić");
  const b = await runChain([throwing], item(2, "x"));
  assert(b.pass);
  assertStringIncludes(b.verdicts[0].note!, "nie udało się ocenić");
});

Deno.test("łańcuch: treść niepełna – odrzucenie po treści zamienione na przepuszczenie z uwagą", async () => {
  const f = buildFilter({ typ: "slowa", od: ["parafia"], slowa: ["zbiórka"] }, {
    secret,
  });
  const incomplete = {
    ...item(1, "x", "początek bez słowa"),
    fields: { od: "parafia" },
    incomplete: true,
  };
  const r = await runChain([f], incomplete);
  assert(r.pass);
  assertStringIncludes(r.verdicts[0].note!, "treść niepełna");
  // Odrzucenie po nadawcy nie zależy od treści: zostaje.
  const other = await runChain([f], { ...incomplete, fields: { od: "inny" } });
  assert(!other.pass);
  // Jev widzi tylko 16k znaków: niska ocena długiego maila też przepuszcza.
  const net = jevDeps([score(0.1), score(0.1)]);
  const jev = buildFilter({ typ: "jev", kryteria: "x" }, net.deps);
  assert((await runChain([jev], item(2, "x", "y".repeat(20_000)))).pass);
  assert(!(await runChain([jev], item(3, "x", "krótki"))).pass);
});

Deno.test("łańcuch: wyjątek filtra kończy łańcuch – następny filtr nie odrzuca po cichu", async () => {
  const throwing = {
    cost: 1,
    check: () => Promise.reject(new Error("zepsuty")),
  };
  const rejecting = {
    cost: 2,
    check: () => Promise.resolve({ pass: false, label: "nie" }),
  };
  const r = await runChain([throwing, rejecting], item(1, "x"));
  assert(r.pass);
  assertEquals(r.verdicts.map((v) => v.label), ["błąd filtra"]);
});

Deno.test("łańcuch: uwaga o niepełnej treści także przy pozytywnej ocenie i bez filtrów treści", async () => {
  const f = buildFilter({ typ: "slowa", slowa: ["zbiórka"] }, { secret });
  const incomplete = { ...item(1, "x", "zbiórka"), incomplete: true };
  const hit = await runChain([f], incomplete);
  assert(hit.pass);
  assert(hit.verdicts.some((v) => v.note?.includes("treść niepełna")));
  const bySender = buildFilter({ typ: "slowa", od: ["parafia"] }, { secret });
  const sender = await runChain([bySender], {
    ...incomplete,
    fields: { od: "parafia" },
  });
  assert(sender.pass);
  assert(sender.verdicts.some((v) => v.note?.includes("treść niepełna")));
  const none = await runChain([], incomplete);
  assert(none.verdicts.some((v) => v.note?.includes("treść niepełna")));
});

Deno.test("łańcuch: wyjątek filtra przy niepełnej treści nie gubi uwagi o niej", async () => {
  const throwing = {
    cost: 1,
    check: () => Promise.reject(new Error("zepsuty")),
  };
  const r = await runChain([throwing], {
    ...item(1, "x", "y"),
    incomplete: true,
  });
  assert(r.pass);
  assert(r.verdicts.some((v) => v.label === "błąd filtra"));
  assert(r.verdicts.some((v) => v.note?.includes("treść niepełna")));
});
