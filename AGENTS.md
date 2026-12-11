# Instrukcje dla agentów

- Kod: TypeScript dla Deno. Opis działania i ograniczeń: [README.md](README.md).
- Granice: `sources/` (źródła, rejestr w `sources/source.ts`), `filters/`
  (filtry, rejestr w `filters/filter.ts`), `daemon.ts` (pętla, stan, kolejka),
  `wake.ts` (T3), `secrets.ts` (config.toml Floty), `main.ts` (cienkie CLI).
- Nowe źródło lub filtr: implementacja `Source`/`Filter` z `types.ts`, jedna
  pozycja w rejestrze, testy z atrapą z `src/testing/fakes.ts`.
- Przed commitem: `deno task check`, `deno lint`, `deno fmt --check`,
  `deno task test`. Testy nie łączą się z prawdziwymi usługami i nie budzą
  prawdziwych wątków.
- Repo jest publiczne: żadnych sekretów, adresów, identyfikatorów prawdziwych
  wątków, treści maili ani plików stanu. Przykłady zmyślone.
