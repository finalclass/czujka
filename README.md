# czujka

Demon dla botów T3. Pilnuje źródeł (skrzynka pocztowa IMAP, kanał albo
wiadomości bezpośrednie w Zulipie, plik w katalogu bota, limity subskrypcji
modeli) i budzi wątek bota dopiero wtedy, gdy pojawi się coś, co go dotyczy. Bot
nie musi co kilka godzin sprawdzać tego w rutynie T3.

## Jak działa

1. Demon co kilka sekund przegląda `~/.t3/boty/*/czujki.toml` i sam wczytuje
   zmiany. Niczego w katalogach botów nie zapisuje.
2. Każda czujka co `co` (domyślnie 2 min) albo o stałych godzinach `o` pyta
   źródło o nowe elementy (poza oknem ciszy, jeśli je ustawiono). Przy poczcie
   są to maile o UID większym niż ostatnio widziany; folder jest otwierany tylko
   do odczytu (`EXAMINE`, `BODY.PEEK`), więc nic nie zostaje oznaczone jako
   przeczytane. Pierwszy przebieg tylko ustawia punkt startowy.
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

### Lawina

Jeden przebieg zbiera do 500 elementów (10 porcji po 50); dalsze przyjdą w
następnym przebiegu kilka sekund później. Wybudzenie zawiera szczegóły najwyżej
20 elementów i ok. 8 tys. znaków; o reszcie mówi wprost: ile ich łącznie,
odnośniki (UID, id wiadomości, numery linii) albo zakres „do … włącznie” i jak
do nich dotrzeć w źródle. Nic nie jest pomijane po cichu. Dotyczy to też
nadrabiania po ciszy i po przerwie.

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
`--imap host:port,...` (dodatkowe serwery) i `--bez-uruchamiania`. Serwery (IMAP
i Zulip) są wyliczane z kont użytych w istniejących `czujki.toml`; po dodaniu
czujki z nowym kontem trzeba ponowić `czujka-botow instaluj`
(`czujka-botow sprawdz` to wykrywa). `instaluj` (bez `--bez-uruchamiania`)
zawsze restartuje usługę, żeby działała z zapisaną jednostką. Usługa działa z
wąskimi uprawnieniami Deno: odczyt katalogu botów i danych, zapis tylko danych,
sieć tylko do Jev i tych serwerów, uruchamianie tylko `t3` i `config.ts`. Pliki
źródła `plik` leżą w katalogu bota, więc obejmuje je odczyt katalogu botów.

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
i wysyła do modelu pola elementu oraz do 16 tys. znaków treści.

### Źródło `zulip`

```toml
[czujka.zrodlo]
typ = "zulip"
konto = "przyklad.zulip"             # klucze <konto>.site, .email, .api_key
kanal = "wdrozenia"                  # nazwa kanału…
# temat = "serwer testowy"           #   …opcjonalnie jeden temat
# prywatne_od = [101, 102]           # albo zamiast kanału: DM od tych user_id
# pomin_tematy = ["rutyna"]          # tylko z kanałem; bez wielkości liter i „✔ ”
# pomin_nadawcow = ["bot@example.com", 103]   # adres albo user_id
# start_id = 123456                  # opcjonalnie: zacznij po tej wiadomości
```

Wymaga Zulipa 3.0 lub nowszego (kotwica `newest`). Zawężenie używa operatorów
`stream` i `is:private`, które przyjmują i starsze, i najnowsze wersje (nowsze
nazwy `channel` i `is:dm` działają dopiero od Zulipa 9.0 i 7.0). Tylko odczyt
(`GET /api/v1/messages`), tylko `https://`, bez podążania za przekierowaniami;
klucz idzie wyłącznie w nagłówku. Kursorem jest id ostatniej wiadomości;
pierwszy przebieg ustawia punkt „od teraz” (albo `start_id`). Własne wiadomości
konta i wykluczenia nie budzą, ale przesuwają kursor. Zmiana serwera, konta,
kanału, tematu albo listy nadawców daje nowy punkt startowy z uwagą w
wybudzeniu. Po utracie stanu czujka nadrabia według znacznika czasu (najwyżej
2000 wiadomości wstecz). Filtry widzą pola `od`, `od_adres`, `temat` i treść;
wybudzenie, jak przy poczcie, zawiera tylko nadawcę, kanał, temat, datę i
odnośnik do wiadomości – treść bot czyta sam (skill `zulip`).

### Źródło `plik`

```toml
[czujka.zrodlo]
typ = "plik"
sciezka = "zadania/pytania.md"       # względem katalogu bota
# wzorzec = '^\s*[-*] \[ \]'      # wyrażenie regularne; domyślnie otwarte „- [ ]”
```

Ścieżka musi być względna, bez `..`; także po rozwinięciu dowiązań musi zostać w
katalogu bota (inaczej błąd i brak wybudzenia). Czujka budzi, gdy są linie
pasujące do wzorca, a ich zbiór różni się od ostatnio zgłoszonego (odcisk w
stanie) – ten sam zbiór nie budzi drugi raz. Wybudzenie podaje liczbę linii i
same linie (przycięte, jako niezaufane dane), nowe oznaczone „(nowa)”. Plik jest
czytany strumieniowo w całości; każda pasująca linia przechodzi przez filtry.
Gdy linii jest więcej, niż mieści jeden przebieg (ok. 500), reszta jest oceniana
w kolejnych przebiegach zaraz potem, a zbiór uznaje się za zgłoszony dopiero po
ostatniej porcji. Wszystkie porcje pochodzą z jednej migawki pliku (przed każdą
porcją sprawdzane są tylko rozmiar i czasy modyfikacji); gdy kolejność
pasujących linii zmieni się między porcjami, ocena zaczyna od nowa na nowej
migawce. Uwaga o porcjach trafia tylko do wybudzenia z trafieniem – linie
odrzucone przez filtry nie budzą. Twarde limity: 8 MiB pliku i 5000 pasujących
linii; przekroczenie budzi bota uwagą (także samą, bez trafień; raz na zmianę
stanu), nigdy nie przechodzi po cichu. Brak pliku to nie błąd: czujka czeka, aż
powstanie.

### Źródło `limity`

Zbiera procentowe zużycie okien limitów subskrypcji modeli, prowadzi własną
historię próbek i budzi bota tylko wtedy, gdy deterministyczna, ostrożna
prognoza pokazuje realną nadwyżkę przed resetem okna. Same próbki nikogo nie
budzą. Sygnał to wyłącznie rekomendacja: czujka niczego nie uruchamia.

```toml
[[czujka]]
nazwa = "limity"
watek = "bot-0000-przyklad"
srodowisko = "env-0000-przyklad"     # opcjonalnie: wątek w połączonym środowisku T3
co = "10m"
wiadomosc = "Sprawdź świeżość limitu i zdecyduj, czy podjąć pracę."

[czujka.zrodlo]
typ = "limity"
# parametry (wartości domyślne):
# swiezosc = "20m"      # odczyt starszy = nieświeży
# historia = "24h"      # najkrótsza historia odcinka przed pierwszą prognozą
# min_probek = 12
# pokrycie = 0.5        # udział czasu historii bez luk dłuższych niż `luka`
# luka = "30m"
# bufor = 10            # pp zostawiane zawsze wolne
# prog = 15             # najmniejsza rezerwa (pp ponad bufor), która daje sygnał
# horyzont = "48h"      # sygnał tylko, gdy reset jest bliżej
# odstep = "6h"         # ten sam odcinek puli/okna nie budzi częściej
# waznosc = "2h"        # termin ważności sygnału
# rozbieznosc = 3       # pp; większa różnica między kolektorami = sprzeczność
# margines = 1.25       # mnożnik ostrożności tempa zużycia

[[czujka.zrodlo.kolektor]]
nazwa = "host-a"
typ = "cache"                        # pliki <dostawca>.json z polem usageLimits
katalog = "/home/u/.t3/caches"

[[czujka.zrodlo.kolektor]]
nazwa = "uslugi"
typ = "usage"                        # migawka GET /v1/usage (version 1)
adres = "https://usage.example.test/v1/usage"
login = "przyklad.usage.login"       # klucze config.toml Floty (HTTP Basic)
haslo = "przyklad.usage.haslo"

[[czujka.zrodlo.pula]]
nazwa = "alfa"
rodzaj = "subskrypcja"               # subskrypcja | przedplata | api
modele = "Model Alfa (wszystkie warianty)"
hosty = ["host-a", "host-b"]         # wspólne konto: jedna pula, nie dwie
prace = ["weryfikacja", "testy"]     # dozwolone typy pracy (etykiety)

[[czujka.zrodlo.pula.okno]]
nazwa = "tydzien"
rola = "prognoza"                    # prognoza | ograniczenie
pomiary = ["host-a:dostawca-alfa/weekly", "uslugi:alfa/weekly"]

[[czujka.zrodlo.pula.okno]]
nazwa = "piec-godzin"
rola = "ograniczenie"                # nie może być bliskie wyczerpania
pomiary = ["host-a:dostawca-alfa/five_hour"]
```

- **Pule i okna.** Pula to jeden przydział u dostawcy (jedno konto), niezależnie
  od tego, na ilu maszynach się go używa. Pomiar
  (`<kolektor>:<dostawca>/<okno>`) może należeć tylko do jednej puli i jednego
  okna, więc wspólnej puli nie da się policzyć dwa razy. Odczyty z kilku
  kolektorów tego samego okna się porównuje (nigdy nie sumuje): różnica ponad
  `rozbieznosc` albo różne terminy resetu to sprzeczność i brak sygnału;
  nieświeży kolektor się pomija.
- **Historia** jest osobna dla każdej pary pula/okno, w katalogu danych demona
  (`limity/<skrót czujki>.json`, 0600, zapis atomowy). Odcinek kończy się przy
  nowym terminie resetu albo spadku zużycia; po restarcie demona historia i
  deduplikacja zostają.
- **Prognoza**: tempo = największe z (średnia bieżącego odcinka, ostatnia doba,
  ostatnie zamknięte odcinki) × `margines`; prognoza przy resecie = zużycie +
  tempo × czas do resetu; rezerwa = 100 − `bufor` − prognoza. Sygnał tylko gdy
  rezerwa ≥ `prog`, reset jest bliżej niż `horyzont`, historia jest dość długa i
  gęsta, a wszystkie okna `ograniczenie` mają zapas. Okien się nie sumuje:
  budżet w sygnale to najmniejsza rezerwa.
- **Stan puli** w `status` i `test`: `NADWYŻKA`, `BRAK NADWYŻKI` (limit znany,
  nadwyżki nie da się wykazać, np. za krótka historia), `WYCZERPANE` (okno sięga
  bufora) albo `LIMIT NIEZNANY` (brak odczytu, dane nieświeże, błąd źródła albo
  sprzeczne pomiary). Stan nieznany jest jawnie odróżniony od wyczerpania i
  nigdy nie daje sugestii. Zimny start, brak terminu resetu i reset, który
  minął, też nie dają sygnału. Pule `przedplata` i `api` są tylko pokazywane.
- **Typy pracy**: sygnał podaje wyłącznie etykiety z `prace` swojej puli. Pula
  bez `prace` nie daje sygnału. Ta sama etykieta może być w wielu pulach.
- **Sygnał** (jeden element na pulę): modele, hosty, każde okno (zużycie, reset,
  tempo, prognoza, rezerwa), budżet, dozwolone prace i `wazny_do`. Wiadomość
  zawiera termin ważności i polecenie ponownego sprawdzenia świeżego odczytu
  przed rozpoczęciem pracy. Wybudzenie, którego nie udało się doręczyć przed
  terminem ważności, jest porzucane (z wpisem w dzienniku).
- **Deduplikacja**: para pula/okno budzi najwyżej raz na `odstep`, chyba że
  zmienił się termin resetu.
- `srodowisko` (dowolna czujka): wątek w połączonym środowisku T3; demon wysyła
  `t3 thread send --environment <id> <wątek>`. Wymaga CLI T3, które zna tę flagę
  (`czujka-botow sprawdz` to sprawdza i niczego nie wysyła).
- Katalogi kolektorów `cache` trafiają do `--allow-read` usługi, adres usługi
  `usage` do `--allow-net`; po zmianie trzeba `czujka-botow instaluj`.

### Stałe godziny i okno ciszy

```toml
[[czujka]]
nazwa = "pytania"
watek = "bot-0000-przyklad"
o = ["pn-pt 09:00", "13:00"]         # zamiast `co`; dni opcjonalne
strefa = "Europe/Warsaw"             # strefa IANA; wymagana przy `o` i `cisza`
wiadomosc = "Odpowiedz na otwarte pytania."

[czujka.cisza]                       # opcjonalnie, dla każdego źródła
godziny = "07:00-22:00"              # godziny aktywności (bez przejścia przez północ)
dni = "pn-pt"                        # albo ["pn-czw", "nd"]
szabat = { szerokosc = 48.0, dlugosc = 10.0, margines = 10 }   # minuty
```

Dni: `pn wt sr cz pt sb nd` (także z polskimi znakami), listy po przecinku i
zakresy. Przebieg `o` pominięty przez postój, ciszę albo długi poprzedni
przebieg wykonuje się raz, nie tyle razy, ile terminów minęło (następny termin
liczy się od chwili odczytu źródła). Nowa czujka z `o` sprawdza źródło dopiero o
pierwszym terminie; od razu (także w ciszy, bez budzenia) ustala tylko punkt „od
teraz” poczty i Zulipa, gdy plik nie podaje `start_uid`/`start_id` (po błędzie
połączenia ponawia to w zwykłym rytmie, także w ciszy). Czujka pliku, która nie
ma jeszcze punktu, w ciszy tylko sprawdza dostęp do pliku (błąd widać w
statusie, próby w zwykłym rytmie), a cały stan pliku zgłasza po ciszy. W ciszy
czujka nie sprawdza źródła i nie budzi; wybudzenia z kolejki czekają. Po ciszy
jeden przebieg nadrabia wszystko jednym wybudzeniem. Szabat trwa od zachodu
słońca w piątek (minus margines) do zachodu w sobotę (plus margines) we
wskazanym miejscu. Wszystko jest liczone z bieżącej chwili w podanej strefie,
więc zmiana czasu ani zmiana strefy w pliku niczego nie gubią ani nie dublują;
zmiana `co`/`o`/`strefa` przelicza następny termin (najwyżej jeden dodatkowy
przebieg). Ustawienia, przy których cisza nie miałaby końca (np. godziny
aktywności w całości w szabat) albo miejsce, gdzie w niektóre dni słońce nie
zachodzi, są błędem tej czujki: wstrzymują tylko ją, pozostałe czujki z pliku
działają, a błąd widać w `sprawdz`, `status` i dzienniku. Okno godzin, które w
tygodniu zmiany czasu wypada w luce (np. `02:15-02:45` w Warszawie), jest w tym
jednym tygodniu pominięte – to nie błąd; powtórzona jesienią godzina liczy się w
obu wystąpieniach. Gdy końca ciszy nie da się wyznaczyć, demon sprawdza ją co
kwadrans i odnotowuje to w dzienniku.

## Polecenia

- `czujka-botow sprawdz <czujki.toml> [--bez-t3]` – składnia, plan przebiegów i
  okno ciszy, obecność kluczy Floty (bez wypisywania wartości), czy serwer konta
  jest w uprawnieniach usługi, czy obserwowany plik leży w katalogu bota, i
  istnienie wątku.
- `czujka-botow test <czujki.toml> [--ostatnie N] [--czujka NAZWA]` – ocenia
  ostatnie N elementów (maile z 30 dni, wiadomości z Zulipa, pasujące linie
  pliku) i pokazuje wiadomość, którą dostałby bot. Nikogo nie budzi, nie zmienia
  stanu i nie patrzy na okno ciszy.
- `czujka-botow status` – puls demona, błędy plików i katalogu, konto i wątek
  każdej czujki, plan i okno ciszy (czy czujka jest w ciszy i do kiedy), stan
  czujek i kolejka wybudzeń (próby, następna próba, błąd). Dla źródła `limity`
  także zdrowie i świeżość każdego kolektora (ostatnia próba i sukces, odkryci
  dostawcy i okna) oraz ostatnia ocena każdej puli.
- `czujka-botow porzuc <ID>` – usuwa niedoręczone wybudzenie z kolejki; tylko
  przy zatrzymanej usłudze (`systemctl --user stop czujka-botow`).
- `czujka-botow demon` – sam demon (zwykle uruchamia go systemd).

## Znane ograniczenia

- Poczta tylko przez IMAP z TLS (port z konfiguracji); bez OAuth, tylko hasło
  aplikacji. Nazwy folderów spoza ASCII (modified UTF-7) nie są kodowane.
- Zulip: kanał po nazwie – zmiana nazwy kanału na serwerze wymaga zmiany pliku.
  Bez wzmianek (`@`) i bez kilku kanałów w jednej czujce.
- Plik budzi przy każdej zmianie niepustego zbioru pasujących linii, także gdy
  linii ubywa. Dowiązania są sprawdzane przed odczytem i po nim; podmiana
  dowiązania dokładnie w tej chwili nie jest wykluczona (odczyt i tak tylko w
  granicach uprawnień usługi).
- Wzorzec `wzorzec` (wyrażenie regularne z `czujki.toml`) jest wykonywany bez
  limitu czasu: niefortunne wyrażenie (np. zagnieżdżone kwantyfikatory jak
  `(a+)+`) na długiej linii może zablokować cały demon. Wzorce mają być proste.
- Godziny ciszy nie przechodzą przez północ (`22:00-06:00` trzeba zapisać jako
  aktywność `06:00-22:00`).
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
- Najwyżej 500 elementów na przebieg; reszta w kolejnych przebiegach co kilka
  sekund. Z maili większych niż 10 MB pobierany jest tylko początek (nagłówki i
  tekst zwykle się mieszczą, część załączników może nie zostać wymieniona).
- Stan zawiera treść oczekujących wybudzeń (pola maili); plik ma prawa 0600.
- `--allow-run` dla `config.ts` i `t3` oznacza, że te programy działają poza
  piaskownicą Deno.
- Limity: dane są procentowe (bez tokenów). Zużycie z prac podjętych po sygnale
  nie jest odróżniane od reszty – to celowo górna estymacja. Historia odcinka
  wymaga stałego terminu resetu (okna kroczące, których reset przesuwa się z
  każdym pomiarem, nadają się tylko na `ograniczenie`). Dostawca bez świeżego
  odczytu w żadnym kolektorze ma limit nieznany i nie daje sygnałów. Kolektor
  `usage` ufa migawce usługi (pole `stale` i `error`).
- `czujka-botow status` czyta tylko pliki stanu, pulsu i historii limitów;
  „działa” znaczy, że puls był w ciągu 3 min.

## Rozwój

```sh
deno task check && deno lint && deno fmt --check && deno task test
```

Testy używają atrap serwera IMAP, Zulipa, Jev, `t3`, `config.ts` i zegara; nie
łączą się z prawdziwymi usługami.
