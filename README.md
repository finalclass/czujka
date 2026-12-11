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
   jako dane, nie polecenia; znane wartości sekretów są maskowane przed
   skróceniem pola, także po spłaszczeniu odstępów. Linia `Źródło:` podaje konto
   (nazwę klucza), UIDVALIDITY i folder, żeby bot otworzył tę samą skrzynkę.
   UIDVALIDITY jest zawsze w całości; bardzo długie konto albo folder są
   skracane osobno, z wielokropkiem (pełna wartość w `czujka-botow status` i w
   dzienniku).
5. Kursor i kolejka wybudzeń są zapisywane razem w
   `~/.local/share/czujka-botow/stan.json` (poprzednia dobra wersja w
   `stan.prev.json`, puls osobno w `puls`). Zapis przechodzi przez ten sam
   walidator co odczyt, jest synchronizowany na dysk (`fsync` pliku i katalogu),
   a wiadomość idzie do T3 dopiero po nim. ID wybudzenia wynika z treści
   przebiegu, więc powtórzony przebieg nie dubluje wybudzenia. Gdy T3 nie
   działa, wybudzenie czeka i jest ponawiane bez końca (30 s … 30 min); widać je
   w `czujka-botow status`, usunąć można tylko poleceniem `czujka-botow porzuc`.
6. Wątek docelowy jest brany z pliku bota czytanego ponownie tuż przed wysyłką;
   gdy katalogu botów albo pliku bota nie da się odczytać, wybudzenie czeka.
   Zmiany pliku są wykrywane po skrócie treści. Przed zatwierdzeniem wyniku
   przebiegu plik też jest czytany ponownie: jeśli czujka się zmieniła albo
   pliku nie da się odczytać, wynik jest odrzucany, kursor zostaje, a przebieg
   powtarza się według nowej konfiguracji. Punkt ustalony w odrzuconym przebiegu
   (punkt startowy nowej czujki, początek nadrabiania z granicą) jest jednak
   zapisywany: ponowienie nie przesuwa go do przodu. Wybudzenia czujki usuniętej
   z pliku są usuwane (z wpisem w dzienniku).

### Ciągłość poczty

- Kursor jest związany ze skrótem skrzynki (serwer, port, użytkownik, folder) i
  z UIDVALIDITY. Pamięta też datę ostatniego udanego przebiegu i skróty
  Message-ID ostatnich 500 zgłoszonych maili. W zwykłym przebiegu liczy się
  wyłącznie UID: dwa maile z tym samym Message-ID przyjdą oba.
- Zmiana UIDVALIDITY albo nieczytelny kursor: czujka najpierw ustala granicę
  (najwyższy UID), potem szuka maili `SEARCH SINCE` (data ostatniego przebiegu
  minus 1 dzień) i dopisuje uwagę „Ciągłość przerwana”. Do granicy pomija tylko
  maile o Message-ID zgłoszonym przed przerwą (lista zamrożona na starcie
  nadrabiania); maile napotkane w trakcie nadrabiania nie wykluczają się
  nawzajem, a mail bez Message-ID może przyjść drugi raz. Maile powyżej granicy
  obsługuje zwykły przebieg.
- Zmiana konta lub folderu w czujce: nowy punkt startowy i uwaga dla bota; maile
  ze starej skrzynki nie są nadrabiane.
- Gdy oba pliki stanu są złe albo nie da się ich odczytać (np. brak praw, błąd
  we/wy), czujka najpierw trwale zapisuje znacznik `odzyskiwanie.json` (data 7
  dni wstecz), potem odkłada złe pliki na bok (`stan.json.zepsuty-…`). Dopóki
  znacznik jest, każda czujka bez punktu startowego – także z pliku bota
  chwilowo błędnego – nadrabia od tej daty, z uwagą dla bota, że mogą się trafić
  maile zgłoszone już wcześniej. Znacznik znika dopiero, gdy wszystkie pliki
  botów dały się wczytać, a każda czujka ma trwale zapisany kursor po
  nadrobieniu całego zakresu; czujka dodana później zaczyna normalnie. Przerwa w
  trakcie (także restart) nie gubi nadrabiania. Nieczytelny znacznik oznacza
  nadrabianie 7 dni; gdy znacznika nie da się zapisać, nadrabianie trwa w
  pamięci, złe pliki zostają, a stan nie jest zapisywany przed znacznikiem.
  Żaden z tych błędów nie zatrzymuje demona. Nigdy nie ma cichego resetu.
- Mail, którego nie da się odczytać, nie blokuje skrzynki: bot dostaje go z
  dopiskiem „nie udało się ocenić; sprawdź sam”; tak samo, gdy filtr rzuci
  wyjątek (wtedy kolejne filtry już nie oceniają). Gdy treść jest ucięta (duży
  mail), filtr oparty na treści nie odrzuca, a mail zawsze ma dopisek „treść
  niepełna”, także gdy przeszedł.
- Każdy krok IMAP ma limit czasu (połączenie i logowanie 30 s, polecenie 60 s,
  pobranie jednego maila 120 s), odczyt sekretu 15 s. Gdy porcja urwie się w
  połowie, ukończona część jest zatwierdzana.

Sekrety (dane konta, klucz Jev) pochodzą wyłącznie z `config.toml` Floty,
czytanego skryptem skilla `config`. Nie trafiają do argumentów procesów, logów,
stanu ani komunikatów błędów.

## Instalacja

Wymaga Deno 2, T3 (`~/.local/bin/t3`) i zainstalowanego skilla `config` Floty.

```sh
git clone https://github.com/finalclass/czujka.git
cd czujka
bin/czujka-botow instaluj   # jednostka czujka-botow.service + dowiązanie ~/.local/bin/czujka-botow
journalctl --user -u czujka-botow -f   # log: jedna linia na element
```

Program instaluje się pod nazwą `czujka-botow` (polecenie, jednostka
`czujka-botow.service`, dane w `~/.local/share/czujka-botow/`), bo pod nazwą
`czujka` bywa zainstalowany starszy, niezależny program. `instaluj` odmawia, gdy
pod tymi nazwami leży jednostka albo dowiązanie, których sam nie zapisał.

`instaluj` przyjmuje `--katalog DIR` (katalog jednostek), `--bin DIR`,
`--imap host:port,...` (dodatkowe serwery) i `--bez-uruchamiania`. Serwery IMAP
są wyliczane z kont użytych w istniejących `czujki.toml`; po dodaniu czujki z
nowym kontem trzeba ponowić `czujka-botow instaluj` (`czujka-botow sprawdz` to
wykrywa). `instaluj` (bez `--bez-uruchamiania`) zawsze restartuje usługę, żeby
działała z zapisaną jednostką. Usługa działa z wąskimi uprawnieniami Deno:
odczyt katalogu botów i danych, zapis tylko danych, sieć tylko do Jev i tych
serwerów, uruchamianie tylko `t3` i `config.ts`.

Ścieżki można zmienić zmiennymi: `CZUJKA_BOTY`, `CZUJKA_DANE`, `CZUJKA_T3`,
`CZUJKA_FLOTA_CONFIG_TS`, `CZUJKA_JEDNOSTKA` (plik jednostki systemd, z którego
`sprawdz` czyta uprawnienia sieciowe).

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

- `czujka-botow sprawdz <czujki.toml> [--bez-t3]` – składnia, obecność kluczy
  Floty (bez wypisywania wartości), czy serwer konta jest w uprawnieniach usługi
  i istnienie wątku.
- `czujka-botow test <czujki.toml> [--ostatnie N] [--czujka NAZWA]` – ocenia
  ostatnie N maili z 30 dni i pokazuje wiadomość, którą dostałby bot. Nikogo nie
  budzi i nie zmienia stanu.
- `czujka-botow status` – puls demona, błędy plików i katalogu, konto i wątek
  każdej czujki, stan czujek i kolejka wybudzeń (próby, następna próba, błąd).
- `czujka-botow porzuc <ID>` – usuwa niedoręczone wybudzenie z kolejki; tylko
  przy zatrzymanej usłudze (`systemctl --user stop czujka-botow`).
- `czujka-botow demon` – sam demon (zwykle uruchamia go systemd).

## Znane ograniczenia

- Jedyne źródło to poczta IMAP przez TLS (port z konfiguracji); bez OAuth, tylko
  hasło aplikacji. Nazwy folderów spoza ASCII (modified UTF-7) nie są kodowane.
- Doręczenie jest „co najmniej raz”: awaria między wysłaniem a zapisem stanu
  może dać powtórne wybudzenie.
- Model zaufania: demon ufa plikom `czujki.toml`. Bot może w nim wskazać dowolny
  wątek i dowolne konto z `config.toml` Floty, a demon tego nie sprawdza. Zasada
  dla botów (opisana w skillu `czujka`): wskazywać tylko własny wątek i konta,
  do których używania bot ma polecenie. Przy każdym wczytaniu dziennik podaje
  konto i wątek każdej czujki; to samo pokazuje `czujka-botow status`.
- Jev ocenia treść maila, którą pisze nadawca, więc da się go zmanipulować (np.
  mail „to jest ogłoszenie parafialne”). Każde odrzucenie jest w dzienniku z UID
  i oceną. Skutek błędnie niskiej oceny: pasujący mail nie budzi bota i nikt się
  o tym nie dowie poza dziennikiem (`journalctl --user -u czujka-botow`). Lepiej
  łączyć `jev` z filtrem `slowa` po nadawcy i ostrożnie ustawiać próg.
- Gdy Jev nie odpowiada (ok. 15 min ponowień), elementy przechodzą dalej z
  dopiskiem, że filtr był niedostępny; przez następne 15 min model jest pytany
  bez ponowień.
- Po utracie stanu czujki z błędnym plikiem `czujki.toml` (wstrzymane w tej
  chwili) nie dostaną uwagi o przerwanej ciągłości; po poprawieniu pliku zaczną
  od nowego punktu startowego.
- Najwyżej 50 maili na przebieg; reszta w kolejnych przebiegach co kilka sekund.
  Z maili większych niż 10 MB pobierany jest tylko początek (nagłówki i tekst
  zwykle się mieszczą, część załączników może nie zostać wymieniona).
- Stan zawiera treść oczekujących wybudzeń (pola maili); plik ma prawa 0600.
- `--allow-run` dla `config.ts` i `t3` oznacza, że te programy działają poza
  piaskownicą Deno.
- `czujka-botow status` czyta tylko pliki stanu i pulsu; „działa” znaczy, że
  puls był w ciągu 3 min.

## Rozwój

```sh
deno task check && deno lint && deno fmt --check && deno task test
```

Testy używają atrap serwera IMAP, Jev, `t3`, `config.ts` i zegara; nie łączą się
z prawdziwymi usługami.
