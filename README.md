# czujka

Demon dla botów T3. Pilnuje źródeł (na razie skrzynki pocztowej IMAP) i budzi
wątek bota dopiero wtedy, gdy pojawi się coś, co go dotyczy. Bot nie musi co
kilka godzin sprawdzać poczty w rutynie T3.

## Jak działa

1. Demon co kilka sekund przegląda `~/.t3/boty/*/czujki.toml` i sam wczytuje
   zmiany. Niczego w katalogach botów nie zapisuje.
2. Każda czujka co `co` (domyślnie 2 min) pyta źródło o nowe elementy. Przy
   poczcie są to maile o UID większym niż ostatnio widziany; folder jest
   otwierany tylko do odczytu (`EXAMINE`, `BODY.PEEK`), więc nic nie zostaje
   oznaczone jako przeczytane. Pierwszy przebieg tylko ustawia punkt startowy.
3. Każdy nowy element przechodzi przez filtry po kolei, od najtańszego: `slowa`
   (słowa kluczowe), potem `jev` (model TypeSafe Jev). Element musi przejść
   wszystkie filtry.
4. Jeśli coś przeszło, demon wysyła do wątku bota **jedną** wiadomość na
   przebieg (`t3 thread send`): listę elementów z polami `od`, `temat`, `data`
   itd., bez treści maili. Pola z zewnątrz są oczyszczone, przycięte i opisane
   jako dane, nie polecenia.
5. Kursor i kolejka wybudzeń są zapisywane razem w
   `~/.local/share/czujka/stan.json`. Gdy T3 nie działa, wybudzenie czeka i jest
   ponawiane (30 s … 30 min, najdłużej 24 h).

Sekrety (dane konta, klucz Jev) pochodzą wyłącznie z `config.toml` Floty,
czytanego skryptem skilla `config`. Nie trafiają do argumentów procesów, logów,
stanu ani komunikatów błędów.

## Instalacja

Wymaga Deno 2, T3 (`~/.local/bin/t3`) i zainstalowanego skilla `config` Floty.

```sh
git clone https://github.com/finalclass/czujka.git
cd czujka
bin/czujka instaluj            # jednostka systemd użytkownika + dowiązanie ~/.local/bin/czujka
journalctl --user -u czujka -f # log: jedna linia na element
```

`instaluj` przyjmuje `--katalog DIR` (katalog jednostek), `--bin DIR`,
`--imap host1,host2` (domyślnie `imap.gmail.com,imappro.zoho.eu`) i
`--bez-uruchamiania`. Usługa działa z wąskimi uprawnieniami Deno: odczyt
katalogu botów i danych, zapis tylko danych, sieć tylko do Jev i podanych hostów
IMAP (port 993), uruchamianie tylko `t3` i `config.ts`.

Ścieżki można zmienić zmiennymi: `CZUJKA_BOTY`, `CZUJKA_DANE`, `CZUJKA_T3`,
`CZUJKA_FLOTA_CONFIG_TS`.

## Plik `czujki.toml`

```toml
[[czujka]]
nazwa = "ogloszenia"                 # małe litery, cyfry, - i _
watek = "bot-0000-przyklad"          # wątek bota w T3
co = "5m"                            # 30s, 2m, 1h; najmniej 30s
wiadomosc = "Zapisz nowe ogłoszenia do pamięci."

[czujka.zrodlo]
typ = "poczta"
konto = "przyklad.mail"              # przedrostek kluczy w config.toml Floty
folder = "INBOX"                     # domyślnie INBOX
# start_uid = 1234                   # opcjonalnie: zacznij od tego UID
# start_uidvalidity = 1              #   (tylko gdy UIDVALIDITY się zgadza)

[[czujka.filtr]]
typ = "slowa"                        # w liście: którekolwiek; między listami: wszystkie
od = ["parafia.example"]             # nadawca (nazwa lub adres)
temat = ["ogłoszenia"]
slowa = ["msza", "zbiórka"]          # temat albo treść
pomin = ["newsletter"]               # wyklucza po temacie lub nadawcy

[[czujka.filtr]]
typ = "jev"
kryteria = "Czy to ogłoszenia parafialne na najbliższy tydzień?"
prog = 0.5                           # domyślnie 0.5
# kryteria_tak = "..."               # opcjonalny opis odpowiedzi tak / nie
# kryteria_nie = "..."
```

Konto poczty potrzebuje w `config.toml` Floty kluczy `<konto>.user`,
`.app_password`, `.imap_host`, `.imap_port`. Filtr `jev` używa `fc.jev.api_key`
i wysyła do modelu pola maila oraz do 16 tys. znaków treści.

## Polecenia

- `czujka sprawdz <czujki.toml> [--bez-t3]` – składnia, obecność kluczy Floty
  (bez wypisywania wartości) i istnienie wątku.
- `czujka test <czujki.toml> [--ostatnie N] [--czujka NAZWA]` – ocenia ostatnie
  N maili z 30 dni i pokazuje wiadomość, którą dostałby bot. Nikogo nie budzi i
  nie zmienia stanu.
- `czujka status` – puls demona, błędy plików, stan czujek i kolejka wybudzeń.
- `czujka demon` – sam demon (zwykle uruchamia go systemd).

## Znane ograniczenia

- Jedyne źródło to poczta IMAP przez TLS (port z konfiguracji); bez OAuth, tylko
  hasło aplikacji. Nazwy folderów spoza ASCII (modified UTF-7) nie są kodowane.
- Doręczenie jest „co najmniej raz”: awaria między wysłaniem a zapisem stanu
  może dać powtórne wybudzenie. Wybudzenia niedoręczone przez 24 h są porzucane
  (widać to w `czujka status`).
- Gdy Jev nie odpowiada (ok. 15 min ponowień), elementy przechodzą dalej z
  dopiskiem, że filtr był niedostępny; przez następne 15 min model jest pytany
  bez ponowień.
- Zmiana UIDVALIDITY lub konta/folderu ustawia nowy punkt startowy; maile z
  przerwy mogą przepaść (bot dostaje o tym uwagę).
- Najwyżej 50 maili na przebieg; reszta w kolejnych przebiegach co kilka sekund.
  Z maili większych niż 10 MB pobierany jest tylko początek (nagłówki i tekst
  zwykle się mieszczą, część załączników może nie zostać wymieniona).
- Stan zawiera treść oczekujących wybudzeń (pola maili); plik ma prawa 0600.
- `--allow-run` dla `config.ts` i `t3` oznacza, że te programy działają poza
  piaskownicą Deno.
- `czujka status` czyta tylko plik stanu; „działa” znaczy, że puls był w ciągu 3
  min.

## Rozwój

```sh
deno task check && deno lint && deno fmt --check && deno task test
```

Testy używają atrap serwera IMAP, Jev, `t3`, `config.ts` i zegara; nie łączą się
z prawdziwymi usługami.
