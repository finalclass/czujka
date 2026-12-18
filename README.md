# czujka

Demon dla botów T3. Pilnuje źródeł (skrzynka pocztowa IMAP, kanał albo
wiadomości bezpośrednie w Zulipie, zgłoszenia w Forgejo, plik w katalogu bota,
limity subskrypcji modeli, początek lub koniec szabatu) i budzi wątek bota
dopiero wtedy, gdy pojawi się coś, co go dotyczy. Bot nie musi co kilka godzin
sprawdzać tego w rutynie T3.

## Jak działa

1. Demon co kilka sekund przegląda `~/.t3/boty/*/czujki.toml` i sam wczytuje
   zmiany. Niczego w katalogach botów nie zapisuje.
2. Czujka pyta źródło o nowe elementy w odstępach `co` (domyślnie 2 min) albo o
   stałych godzinach `o`, poza ustawioną ciszą. Wyjątkiem jest `szabat`, który
   sam wyznacza termin z zachodu słońca. Przy poczcie są to maile o UID większym
   niż ostatnio widziany; folder jest otwierany tylko do odczytu (`EXAMINE`,
   `BODY.PEEK`), więc nic nie zostaje oznaczone jako przeczytane. Pierwszy
   przebieg tylko ustawia punkt startowy.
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
   działa, wybudzenie czeka i jest ponawiane (30 s … 30 min). Widać je w
   `czujka-botow status`. Sygnały `limity` i `szabat` wygasają, pozostałe
   wybudzenia można usunąć poleceniem `czujka-botow porzuc`. Każdy wpis kolejki
   ma też **wersję** (zapisaną w kolejce, w danych ponownej oceny i w kursorze
   źródła); ID dla odbiorcy się nie zmienia. Gdy przebieg przynosi nową treść
   wybudzenia o tym samym ID, wpis dostaje nową wersję. Każda operacja
   asynchroniczna (ponowna ocena, wysyłka, wycofanie) po zakończeniu sprawdza,
   czy jej wersja jest nadal aktualna: wynik dla wersji już zastąpionej jest
   odrzucany, więc stara ocena nie usunie nowej treści. Wysyłana jest tylko
   wersja trwale zapisana; przy błędzie zapisu nowa wersja czeka na najbliższy
   udany zapis. Gdy w trakcie udanej wysyłki starej wersji pojawiła się nowsza,
   ta nowsza jest uznawana za doręczoną (to samo ID). Wycofanie (np. gdy
   wybudzenie straciło ważność) jest zapisywane w stanie razem z wersją i
   nakładane na kursor źródła po każdym jego wczytaniu, także po restarcie
   demona i po naprawie błędnego pliku bota – oznacza tylko zgłoszenie tej
   wersji. Każde zgłoszenie wychodzi najwyżej raz i nie ginie, dopóki jest
   aktualne i ważne. Stan i kolejka bez wersji (sprzed tej zmiany) są
   przyjmowane bez zmian zachowania źródeł innych niż `limity`.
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
odnośniki (UID, id wiadomości, numery zgłoszeń albo linii) albo zakres „do …
włącznie” i jak do nich dotrzeć w źródle. Nic nie jest pomijane po cichu.
Dotyczy to też nadrabiania po ciszy i po przerwie.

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
`--imap host:port,...` (dodatkowe serwery, także inne niż IMAP) i
`--bez-uruchamiania`. Serwery (IMAP, Zulip i Forgejo) są wyliczane z kont
użytych w istniejących `czujki.toml`; po dodaniu czujki z nowym kontem trzeba
ponowić `czujka-botow instaluj` (`czujka-botow sprawdz` to wykrywa). `instaluj`
(bez `--bez-uruchamiania`) zawsze restartuje usługę, żeby działała z zapisaną
jednostką. Usługa działa z wąskimi uprawnieniami Deno: odczyt katalogu botów i
danych, zapis tylko danych, sieć tylko do Jev i tych serwerów, uruchamianie
tylko `t3` i `config.ts`. Pliki źródła `plik` leżą w katalogu bota, więc
obejmuje je odczyt katalogu botów.

Ścieżki można zmienić zmiennymi: `CZUJKA_BOTY`, `CZUJKA_DANE`, `CZUJKA_T3`,
`CZUJKA_T3_SRODOWISKA` (polecenie dla połączonych środowisk, niżej),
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

### Źródło `forgejo`

Nowe zgłoszenia w repozytorium; opcjonalnie także zmiany zgłoszeń otwartych.
Jedno wybudzenie na niepusty przebieg, więc `co = "3h"` albo stałe godziny `o`
dają jedną paczkę na okno, a puste okno nikogo nie budzi.

```toml
[[czujka]]
nazwa = "zgloszenia"
watek = "bot-0000-przyklad"
strefa = "Europe/Warsaw"
o = ["07:00", "10:00", "13:00", "16:00", "19:00"]   # okna po 3 h, tylko za dnia
wiadomosc = "Przejrzyj zgłoszenia z listy."

[czujka.cisza]                       # także ponowienia i zaległe dostawy
godziny = "07:00-21:00"

[czujka.zrodlo]
typ = "forgejo"
konto = "przyklad.git"               # klucze <konto>.url i <konto>.token
repo = "przyklad/projekt"            # właściciel/nazwa
# zmiany = true                      # także wznowienia, zmiany treści, komentarze
# pomin_autorow = ["bot"]            # loginy; ich zgłoszenia i komentarze nie budzą
# pomin_znaczniki = ["<!-- bot:"]    # wpis z ostatnią linią od tego tekstu nie budzi
# pomin_zamkniete = true             # nowe, ale już zamknięte przed odczytem nie budzi
# start_numer = 120                  # opcjonalnie: zacznij po tym zgłoszeniu
```

- **Dostęp**: tylko odczyt (`GET /api/v1/repos/…`), tylko `https://`, adres bez
  ścieżki, bez podążania za przekierowaniami; token idzie wyłącznie w nagłówku i
  wystarcza mu odczyt repozytorium i zgłoszeń. Adres serwera (`.url`) nie jest
  maskowany, bo jest częścią odnośników.
- **Nowe zgłoszenia**: kursorem jest najwyższy widziany numer. Pierwszy przebieg
  ustala punkt „od teraz” bez budzenia (albo `start_numer`). Każdy następny
  czyta strony od najnowszych do punktu, więc zgłoszenia z nocy, z ciszy i z
  postoju dochodzą raz, w kolejności numerów. PR-y nie budzą. Gdy lista zmieni
  się między stronami, jest czytana od nowa; przy błędzie kursor zostaje, a
  czujka ponawia.
- **`zmiany`**: jedno zgłoszenie to jeden element z polem `powod`: `nowe`,
  `wznowione`, `zmieniony tytuł albo opis`, `komentarze: N (autorzy)` (także
  edytowane). Dotyczy tylko zgłoszeń otwartych w chwili odczytu. Etykiety,
  przypisania, kamienie milowe i zamknięcie nie budzą. Włączenie w działającej
  czujce ustala punkt zmian „od teraz”; punkt nowych zgłoszeń zostaje. Gdy
  odczyt zmian się nie uda, nowe zgłoszenia i tak wychodzą, a zmiany dochodzą w
  ponowieniu.
- **Bez pętli**: bot, który przy `zmiany` sam komentuje zgłoszenia, budziłby się
  własnymi wpisami. Gdy pisze z osobnego konta, podaj je w `pomin_autorow`; gdy
  z konta, którego używa też człowiek, niech kończy komentarze znacznikiem (np.
  `<!-- bot:… -->`) z `pomin_znaczniki`. Liczy się tylko ostatnia niepusta linia
  wpisu, więc odpowiedź cytująca wpis bota budzi.
- **Ciągłość**: kursor jest związany z serwerem i stałym id repozytorium: zmiana
  jego nazwy nie gubi punktu (nową nazwę trzeba wpisać w `repo`), a inne
  repozytorium to nowy punkt z uwagą w wybudzeniu. Po utracie stanu czujka
  nadrabia od daty znacznika: nowe zgłoszenia, a przy `zmiany` także komentarze
  i wznowienia (samych zmian treści z tego czasu nie wykryje).
- Filtry widzą pola `od`, `od_adres` (login), `temat` i treść (opis i nowe
  komentarze). Wybudzenie zawiera numer (`#12`; dla zmian `#12 (zmiana …)`),
  autora, tytuł, stan, etykiety, datę założenia i odnośnik – treść bot czyta
  sam.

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

### Źródło `szabat`

Wybierz jeden albo oba wpisy. Wstaw własny identyfikator wątku, strefę IANA i
współrzędne w stopniach. Każdy wpis ma własną wiadomość i przesunięcie. Samo
nadejście terminu budzi wątek. Źródło nie potrzebuje sieci, konta ani innych
zdarzeń.

```toml
[[czujka]]
nazwa = "przed-szabatem"
watek = "bot-0000-przyklad"
strefa = "Europe/Warsaw"
wiadomosc = "Przypomnij o zbliżającym się początku szabatu."

[czujka.zrodlo]
typ = "szabat"
moment = "poczatek"
szerokosc = 50.0
dlugosc = 20.0
przesuniecie = -30   # 30 minut przed zachodem w piątek

[[czujka]]
nazwa = "po-szabacie"
watek = "bot-0000-przyklad"
strefa = "Europe/Warsaw"
wiadomosc = "Sprawdź, co czekało do końca szabatu."

[czujka.zrodlo]
typ = "szabat"
moment = "koniec"
szerokosc = 50.0
dlugosc = 20.0
przesuniecie = +30   # 30 minut po zachodzie w sobotę
```

- Pomiń `przesuniecie` lub ustaw `0`, aby obudzić wątek o samym zachodzie.
  Dozwolone są pełne minuty od −720 do +720. Nie podawaj `co`, `o` ani filtrów.
- Demon liczy zachód jak w `okno_ciszy`, dla lokalnego piątku lub soboty.
  Uwzględnia zmianę czasu i przesunięcie przez północ. Brak zachodu w wybranym
  dniu tygodnia w bieżącym lub następnym roku to błąd czujki. Demon sprawdza,
  czy termin nadszedł, co kilka sekund.
- Po dodaniu lub zmianie planu czujka zaczyna od chwili wczytania. Po restarcie
  pamięta termin. Wybudzenie jest ważne przez **15 minut od terminu**, a jeśli
  miało przyjść przed zachodem, wygasa najpóźniej o zachodzie. Dotyczy to też
  postojów, ponawiania dostawy i obu rodzajów ciszy. Przykładowo,
  `[czujka.cisza]` obejmująca cały szabat wyciszy wybudzenie o piątkowym
  zachodzie. Zmiana planu unieważnia poprzednią oczekującą dostawę.
- Zapisz przykład poza katalogiem botów i sprawdź terminy bez wybudzeń.
  `czujka-botow sprawdz przyklad.toml --bez-t3` pokaże najbliższy termin, a
  `czujka-botow test przyklad.toml` pokaże pięć kolejnych, wpływ ciszy i
  przykład wiadomości na pierwszy termin. W pliku z innymi źródłami wybierz tę
  czujkę przez `test <plik> --czujka przed-szabatem`.

### Źródło `limity`

Zbiera procentowe zużycie okien limitów subskrypcji modeli, prowadzi własną
historię próbek i budzi bota tylko wtedy, gdy deterministyczna, ostrożna
prognoza pokazuje realną nadwyżkę przed resetem okna. Same próbki nikogo nie
budzą. Sygnał to wyłącznie rekomendacja: czujka niczego nie uruchamia. Filtrów
`jev` nie da się użyć z tym źródłem (wywołują model); `slowa` są dozwolone.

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
# swiezosc = "20m"      # pomiar starszy = nieświeży
# historia = "24h"      # najkrótsza historia odcinka przed pierwszą prognozą
# min_probek = 12
# pokrycie = 0.5        # udział czasu historii bez luk dłuższych niż `luka`
# luka = "30m"
# ciaglosc = "2h"       # po przerwie: tyle ciągłej historii przed prognozą
# min_probek_ograniczenia = 3   # świeżych próbek okna-ograniczenia
# bufor = 10            # pp zostawiane zawsze wolne
# prog = 15             # najmniejsza rezerwa (pp ponad bufor), która daje sygnał
# horyzont = "48h"      # sygnał tylko, gdy reset jest bliżej (najwyżej "366d")
# odstep = "6h"         # najmniejszy odstęp kolejnych sygnałów jednego okna
# zmiana = 5            # pp; o tyle musi wzrosnąć budżet, by zgłosić ponownie
# waznosc = "2h"        # najdłuższy termin ważności sygnału
# rozbieznosc = 3       # pp; większa różnica między kolektorami = sprzeczność
# margines = 1.25       # mnożnik ostrożności tempa zużycia
# min_czas_uzyteczny = "2h"   # tylko przy oknach ciszy: najmniej czasu poza nimi do resetu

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
# plik_logowania = "/home/u/.config/przyklad/client.json"  # albo zamiast login/haslo

[[czujka.zrodlo.okno]]
nazwa = "tydzien"
pomiary = ["host-a:dostawca-alfa/weekly", "uslugi:alfa/weekly"]
# konto = "konto-alfa"               # opcjonalna etykieta konta (tożsamość okna)

[[czujka.zrodlo.okno]]
nazwa = "piec-godzin"
pomiary = ["host-a:dostawca-alfa/five_hour"]

[[czujka.zrodlo.pula]]
nazwa = "alfa"
rodzaj = "subskrypcja"               # subskrypcja | przedplata | api
modele = "Model Alfa (wszystkie warianty)"
hosty = ["host-a", "host-b"]         # wspólne konto: jedna pula, nie dwie
prace = ["weryfikacja", "testy"]     # dozwolone typy pracy (etykiety)
budzet = "tydzien"                   # okno, którego nadwyżkę się zgłasza
ograniczenia = ["piec-godzin"]       # okna, które nie mogą być bliskie wyczerpania
```

- **Okna i pule.** Okno (`[[czujka.zrodlo.okno]]`) to jeden licznik u dostawcy,
  opisany raz, z listą pomiarów (`<kolektor>:<dostawca>/<okno>`). Pomiar należy
  do jednego okna. Pula to zakres modeli i hostów korzystający z przydziału;
  wskazuje okna przez `budzet` i `ograniczenia`. Kilka pul może mieć ten sam
  `budzet` (wspólne okno, np. kilka modeli jednego dostawcy): sygnał jest wtedy
  jeden na okno i wymienia wszystkie zakresy, bo budżet jest jeden. Jedno okno
  jest albo budżetem, albo ograniczeniem; okno nieużywane przez żadną pulę to
  błąd. Pule `przedplata` i `api` nie mają budżetu, ograniczeń ani prac i są
  tylko pokazywane.
- **Pomiary.** Odczyty z kilku kolektorów tego samego okna się porównuje (nigdy
  nie sumuje): różnica ponad `rozbieznosc` albo różne terminy resetu to
  sprzeczność i brak sygnału; nieświeży kolektor się pomija. Okno, które w
  jednej migawce kolektora występuje dwa razy z identycznym odczytem, liczy się
  raz; dwa różne odczyty tego okna to sprzeczność. Migawka obcięta limitem
  rekordów (więcej okien w pliku albo mierników w odpowiedzi niż limit) jest w
  całości niewiarygodna – pominięty wpis mógł przeczyć przeczytanemu – więc daje
  `LIMIT NIEZNANY` i nie trafia do historii. Dwa kolektory na tym samym katalogu
  albo adresie to błąd konfiguracji; adresy porównuje się bez fragmentu (`#…`),
  wielkości liter w nazwie hosta, domyślnego portu i końcowego `/` ścieżki (inna
  ścieżka albo zapytanie to inne źródło). Wiek pomiaru liczy się od czasu
  pomiaru (`updatedAt` usługi albo czasu w pliku cache), nie od chwili odczytu.
  Odczyt z tym samym czasem pomiaru co zapisana próbka, a innym zużyciem (ponad
  `rozbieznosc`) albo innym resetem, to sprzeczność (`LIMIT NIEZNANY` w tym
  przebiegu); odczyt nigdy nie obniża zużycia względem próbki z tego samego albo
  późniejszego czasu pomiaru. Obie kontrole działają najpierw dla każdego
  kolektora osobno – względem jego ostatniego przyjętego odczytu, przed
  połączeniem z innymi – bo połączenie (najwyższe zużycie, najstarszy czas)
  mogłoby sprzeczność albo spadek jednego kolektora ukryć. Odczyt odrzucony na
  dowolnym etapie niczego w stanie okna nie zmienia.
- **Kolektor `usage`**: miernik ze `stale`, `error` albo resetem w przeszłości
  daje `LIMIT NIEZNANY`. Tekst błędu z usługi nie trafia do historii ani
  `status` (zamiast niego własny opis znanego kodu błędu). Dane logowania:
  klucze Floty (`login`, `haslo`) albo `plik_logowania` – plik JSON z polami
  `username` i `password`, czytany w miejscu (do 64 KiB).
- **Historia** jest osobna dla każdego okna, w katalogu danych demona
  (`limity/<skrót czujki>.json`, 0600, zapis atomowy; przy błędzie zapisu demon
  ponawia go w kolejnych przebiegach). Odcinek kończy się przy nowym terminie
  resetu albo spadku zużycia. Tożsamość okna to konto i źródła pomiarów,
  zapisywana tylko jako skrót (adres usługi ani ścieżka katalogu nie trafiają do
  historii, kursora, kolejki ani `status`): po ich zmianie historia i
  deduplikacja okna zaczynają się od zera (zimny start). Po restarcie demona
  historia i deduplikacja zostają. Pomiar starszy niż ostatnia próbka okna jest
  pomijany (nie poprawia ani zużycia, ani budżetu).
- **Tożsamość konta.** Demon zapisuje przy oknie skrót konta, z którego pochodzi
  odczyt (same skróty, bez danych konta). Kolektor `cache` bierze go z pól pliku
  dostawcy (odcisk poświadczeń, przestrzeń robocza, e-mail), gdy któreś jest
  podane. Usługa `usage` nie podaje konta dostawcy, więc jej znacznikiem jest
  adres usługi i login (klucz Floty albo `plik_logowania`): przelogowanie usługi
  na inne konto bez zmiany loginu nie jest wykrywane. Gdy znacznik konta okna
  się zmieni – także gdy pojawi się albo zniknie, np. po aktualizacji klienta,
  który zaczął go zapisywać – okno zaczyna od zera (zimny start, jednorazowo), a
  sygnał z poprzedniego konta jest wycofywany. Znacznik zmienia tylko wiarygodny
  odczyt (świeży, poprawny, nieobcięty), i to dopiero po pełnej walidacji okna,
  łącznie ze zgodnością kolektorów; odczyt nieświeży, błędny, obcięty albo
  sprzeczny z innym kolektorem nie zmienia ani znacznika, ani historii. Historia
  sprzed znaczników jest przyjmowana bez zerowania.
- **Prognoza**: tempo = największe z (średnia bieżącego odcinka, ostatnia doba,
  ostatnie zamknięte odcinki) × `margines`; przyrost liczy się od czasu pomiaru;
  prognoza przy resecie = zużycie + tempo × czas do resetu; rezerwa = 100 −
  `bufor` − prognoza. Sygnał tylko gdy rezerwa ≥ `prog`, reset jest bliżej niż
  `horyzont`, historia jest dość długa i gęsta (po przerwie potrzeba `ciaglosc`
  ciągłej historii), a wszystkie ograniczenia mają zapas. Ograniczenie bez
  historii (`min_probek_ograniczenia` świeżych próbek) albo bez terminu resetu
  blokuje sygnał.
- **Stan puli** w `status` i `test`: `NADWYŻKA`, `BRAK NADWYŻKI` (limit znany,
  nadwyżki nie da się wykazać, np. za krótka historia), `WYCZERPANE` (okno sięga
  bufora) albo `LIMIT NIEZNANY` (brak odczytu, dane nieświeże, błąd źródła albo
  sprzeczne pomiary). Stan nieznany jest jawnie odróżniony od wyczerpania i
  nigdy nie daje sugestii. Zimny start, brak terminu resetu i reset, który
  minął, też nie dają sygnału.
- **Stan kolektora** w `status` i `test` rozdziela odczyt (czy plik albo
  odpowiedź dało się przeczytać) od wieku najnowszego wiarygodnego pomiaru:
  `zdrowy` tylko przy udanym odczycie ze świeżym pomiarem. Kolektor, który
  odpowiada, ale w ostatnim odczycie nie dał żadnego wiarygodnego pomiaru, to
  `PROBLEM (odpowiada, dane nieświeże)` albo
  `PROBLEM (odpowiada, brak odczytów
  okien)` – także gdy wcześniejszy pomiar
  jest jeszcze w oknie świeżości. Pomiar starszy niż `swiezosc` nie jest
  wiarygodny, także gdy źródło nie oznaczyło go jako nieaktualny.
- **Typy pracy**: sygnał podaje wyłącznie etykiety z `prace` puli. Pula bez
  `prace` nie daje sygnału. Ta sama etykieta może być w wielu pulach.
- **Sygnał** (jedno wybudzenie na okno-budżet): zakresy (pule z modelami i
  hostami), okno i ograniczenia (zużycie, reset, tempo, prognoza, rezerwa),
  budżet, dozwolone prace i `wazny_do`. Termin ważności to najwcześniejszy z:
  teraz + `waznosc`, reset okna i resety ograniczeń; każde wybudzenie ma własny.
  Wiadomość prosi o ponowne sprawdzenie świeżego odczytu przed pracą.
- **Przed wysyłką** (także przy każdym ponowieniu) demon jeszcze raz czyta
  pomiary i ocenia okno oraz każde ograniczenie zgłoszonych zakresów. Gdy
  nadwyżki już nie ma, zmieniło się źródło, konto albo reset okna lub
  któregokolwiek ograniczenia, zmieniły się zakresy (dodany lub utracony zakres,
  inne modele, hosty lub prace – kolejność w pliku bez znaczenia), zmienił się
  zestaw okien przypisanych do zakresów (budżet i ograniczenia każdej puli –
  także przeniesienie puli na inne ograniczenie), budżet spadł o co najmniej
  `zmiana` pp albo zapas ograniczenia spadł o co najmniej `zmiana` pp,
  wybudzenie jest wycofywane (z wpisem w dzienniku); ewentualny nowy sygnał
  powstaje zwykłą drogą. Termin ważności sprawdza się jeszcze raz tuż przed
  wysyłką, po ponownej ocenie, a świeżość pomiarów liczy się zegarem z chwili po
  odczycie kolektorów. Wybudzenie, którego nie udało się doręczyć przed terminem
  ważności, jest porzucane. Wszystkie porównania z progami (`prog`, `zmiana`)
  używają wartości bez zaokrągleń; zaokrąglenie jest tylko w treści wybudzenia.
- **Deduplikacja**: `odstep` to twardy limit – okno nie budzi ponownie przed
  jego upływem, także przy nowym terminie resetu. Po nim budzi tylko przy
  istotnej zmianie (nowy termin resetu, budżet większy o co najmniej `zmiana`
  pp, nowe zakresy albo inne prace, modele lub hosty zakresów). Nowy zakres przy
  tym samym budżecie i resecie to nowe wybudzenie, nie duplikat poprzedniego.
  Gdy wybudzenie o tej samej treści jeszcze czeka w kolejce (np. zakresy A → B →
  A), nowe zastępuje jego treść i termin ważności. Wybudzenie wycofane albo
  porzucone przed doręczeniem nie blokuje okna: po upływie `odstep` okno może
  zostać zgłoszone ponownie, także przy tym samym budżecie, resecie i zakresach.
  Powrót do treści już doręczonej (np. zakresy A → A+B → A przy tym samym
  budżecie i resecie) daje nowe ID z numerem kolejnym (`<id>-1`), a nie powtórkę
  doręczonego; demon pamięta 100 ostatnich doręczonych treści na czujkę.
- **Limity odczytu**: plik cache i ciało odpowiedzi do 1 MiB, najwyżej 100
  plików dostawców, 50 okien w pliku i 100 mierników w migawce, 20 s na
  zapytanie usługi i 10 s na cały odczyt katalogu cache (limit obejmuje każdy
  pojedynczy odczyt pliku, także zawieszony); historia najwyżej 5000 próbek na
  odcinek. Kod stanu i powód niedostępności z pliku cache spoza znanej listy nie
  trafiają do `status` – także z wcześniej zapisanego stanu (przy wczytaniu
  zamieniane są na opis ogólny).
- Katalogi kolektorów `cache` i pliki `plik_logowania` trafiają do
  `--allow-read` usługi, adres usługi `usage` do `--allow-net`; po zmianie
  trzeba `czujka-botow instaluj`.

### Pytania do użytkownika (`--no-answer`)

Od T3 0.1.16 `t3 thread send` do wątku, który czeka na odpowiedź użytkownika na
pytanie, **staje się tą odpowiedzią**. Wybudzenie nigdy nie może odpowiedzieć za
użytkownika, więc każda wysyłka (lokalna i do połączonego środowiska) idzie z
`--no-answer`.

- Kod 4 (wątek czeka na odpowiedź): nic nie wysłano, wybudzenie zostaje w
  kolejce i jest ponawiane co 5 minut, bez końca. To nie awaria: nie rośnie
  licznik prób ani przerwa, w dzienniku jest jeden wpis na początku czekania, a
  `czujka-botow status` pokazuje, od kiedy wątek czeka na odpowiedź. Późniejsze
  wybudzenia tej czujki czekają w kolejności. Sygnał z terminem ważności (np.
  nadwyżka limitów) nadal wygasa w swoim terminie i jest oceniany ponownie.
- Obsługi flagi czujka nie zapamiętuje: każda próba zaczyna się od
  `--no-answer`, a polecenie, które flagi nie zna, odrzuca ją przed wysłaniem
  czegokolwiek. Po podmianie CLI flaga działa więc od najbliższej próby, bez
  ponownej instalacji i restartu. Wątek lokalny budzi `CZUJKA_T3`, a gdy ono nie
  zna flagi – polecenie z `CZUJKA_T3_SRODOWISKA` (bez `--environment`). To
  zwykły stan po aktualizacji: wydanie T3 nie ma `--no-answer`, ma ją tylko CLI
  forka.
- Bez flagi czujka wysyła tylko przez **przypiętą kopię** T3 0.1.0–0.1.15 (te
  wersje nie odpowiadają na pytania), nigdy przez samo `CZUJKA_T3`: aktualizacja
  mogłaby podmienić je między odczytem wersji a wysyłką. Kopie robi
  `czujka-botow instaluj` w `<katalog danych>-cli/` (poza prawem zapisu demona).
  Kopia uruchamia wprost pliki, na które nakładka albo dowiązanie wskazywały
  przy instalacji, i za każdym razem porównuje ich i-węzeł, rozmiar i czas
  zmiany (dla skryptu także jego katalogu); po zmianie odmawia. Nakładki innej
  niż samo `exec /ścieżka… "$@"` ani programu leżącego wprost pod `CZUJKA_T3`
  nie da się przypiąć.
- Gdy nie ma ani flagi, ani ważnej kopii, wybudzenie czeka w kolejce z błędem.
- Okno, które zostaje: nadpisanie przypiętych plików w miejscu dokładnie między
  ich sprawdzeniem a wczytaniem przez uruchamiany właśnie program (np. ręczna
  przebudowa CLI w tym samym katalogu na wersję bez flagi). Aktualizacja, która
  instaluje wersję w nowym katalogu i podmienia nakładkę, w to okno nie trafia.
- Kod 0 to wysłana wiadomość, także z nieczytelnym wynikiem: czujka zapisuje to
  w dzienniku i nie ponawia.
- `czujka-botow sprawdz` (bez `--bez-t3`) pokazuje, którym poleceniem i jak
  zabezpieczone pójdą wybudzenia.
- Pytanie zadane dokładnie między sprawdzeniem a wysyłką nie dostanie
  odpowiedzi: wiadomość staje wtedy w kolejce wątku. Prośby o zgodę
  (uprawnienia) to nie pytania; wiadomość ich nie zatwierdza.

### Połączone środowiska (`srodowisko`)

`srodowisko` (dowolna czujka) wskazuje wątek w połączonym środowisku T3. Zwykłe
polecenie `t3` nie zna flagi `--environment`, więc takie dostawy idą osobnym
poleceniem ze zmiennej `CZUJKA_T3_SRODOWISKA` (bezwzględna ścieżka do CLI T3 ze
wsparciem `t3 thread send --environment <id>`). Ustaw ją przed
`czujka-botow instaluj`; trafi do jednostki i do `--allow-run`. Dostawy bez
`srodowisko` idą przez `CZUJKA_T3`, a tym poleceniem tylko wtedy, gdy
`CZUJKA_T3` nie ma bezpiecznej wysyłki (`--no-answer`, wyżej).

- Bez tej zmiennej demon nie wysyła dostaw do połączonych środowisk (nigdy do
  lokalnego wątku o tym samym identyfikatorze); zostają w kolejce z błędem.
- `czujka-botow sprawdz` zgłasza błąd, gdy zmiennej brak albo zainstalowana
  usługa ma inną, i sprawdza flagę `--environment` w pomocy tego polecenia
  (niczego nie wysyła).
- Odmowa połączonego środowiska (niezerowy kod i `Linked environment <id>: …`)
  to zwykły błąd dostawy: wybudzenie jest ponawiane.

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
teraz” poczty, Zulipa i Forgejo, gdy plik nie podaje
`start_uid`/`start_id`/`start_numer` (po błędzie połączenia ponawia to w zwykłym
rytmie, także w ciszy). Czujka pliku, która nie ma jeszcze punktu, w ciszy tylko
sprawdza dostęp do pliku (błąd widać w statusie, próby w zwykłym rytmie), a cały
stan pliku zgłasza po ciszy. W ciszy czujka nie sprawdza źródła i nie budzi;
wybudzenia z kolejki czekają. Po ciszy jeden przebieg nadrabia wszystko jednym
wybudzeniem. Szabat trwa od zachodu słońca w piątek (minus margines) do zachodu
w sobotę (plus margines) we wskazanym miejscu. Wszystko jest liczone z bieżącej
chwili w podanej strefie, więc zmiana czasu ani zmiana strefy w pliku niczego
nie gubią ani nie dublują; zmiana `co`/`o`/`strefa` przelicza następny termin
(najwyżej jeden dodatkowy przebieg). Ustawienia, przy których cisza nie miałaby
końca (np. godziny aktywności w całości w szabat) albo miejsce, gdzie w niektóre
dni słońce nie zachodzi, są błędem tej czujki: wstrzymują tylko ją, pozostałe
czujki z pliku działają, a błąd widać w `sprawdz`, `status` i dzienniku. Okno
godzin, które w tygodniu zmiany czasu wypada w luce (np. `02:15-02:45` w
Warszawie), jest w tym jednym tygodniu pominięte – to nie błąd; powtórzona
jesienią godzina liczy się w obu wystąpieniach. Gdy końca ciszy nie da się
wyznaczyć, demon sprawdza ją co kwadrans i odnotowuje to w dzienniku.

### Okna ciszy (`okno_ciszy`)

Cotygodniowe okna, w których czujki nikogo nie budzą (np. stały dzień wolny od
zachodu słońca w piątek do sobotniego wieczora). Lista na poziomie pliku
obowiązuje wszystkie czujki; czujka może mieć własną listę, która zastępuje
listę pliku (`okno_ciszy = []` wyłącza okna dla tej czujki).

```toml
[[okno_ciszy]]                       # dla wszystkich czujek z pliku
strefa = "Europe/Berlin"             # strefa IANA
szerokosc = 50.0                     # współrzędne: tylko przy granicy `zachod`
dlugosc = 10.0
od = { dzien = "pt", zachod = -20 }  # 20 min przed zachodem w piątek
do = { dzien = "sb", zachod = 60 }   # godzinę po zachodzie w sobotę

[[okno_ciszy]]
strefa = "Europe/Berlin"
od = { dzien = "nd", godzina = "23:00" }   # przez północ…
do = { dzien = "pn", godzina = "06:00" }   # …i przez granicę tygodnia

[[czujka]]
nazwa = "poczta-nocna"
okno_ciszy = []                      # ta czujka budzi także w oknach pliku
# … (reszta czujki jak zwykle, `okno_ciszy` przed `[czujka.zrodlo]`)
```

- Granica okna to dzień tygodnia (`pn wt sr cz pt sb nd`, także z polskimi
  znakami) i albo stała godzina w strefie (`godzina = "HH:MM"`), albo zachód
  słońca ± minuty (`zachod`, liczba całkowita, najwyżej ±720). Zachód liczy się
  lokalnie ze współrzędnych, bez sieci (dokładność kilku minut). Koniec okna to
  najbliższy dzień `do` po początku, więc okno może przechodzić przez północ i
  przez niedzielę. Zachodzące na siebie okna łączą się w jedno.
- `sprawdz` odrzuca złe dni i godziny, brak współrzędnych przy `zachod`, okna
  zakrywające cały tydzień i okna, których długość zależałaby od pory roku tak,
  że koniec byłby niejednoznaczny. Miejsce, gdzie w któryś dzień słońce nie
  zachodzi, to błąd tej czujki; gdyby mimo to zachodu zabrakło w chwili
  obliczeń, okno obejmuje cały ten dzień: początek liczony od północy tej daty,
  koniec od północy następnej (z przesunięciem `zachod`). Gdy okien nie da się
  obliczyć, demon zapisuje błąd w dzienniku i zachowuje się jak w ciszy – nie
  budzi. Błąd okien pliku dotyczy tylko czujek bez własnej listy.
- Zmiana czasu: godzina powtórzona jesienią to na początku okna jej pierwsze, a
  na końcu ostatnie wystąpienie (cisza raczej dłuższa). Godzina, której wiosną
  nie ma, to chwila przestawienia zegara; okno leżące całe w tej luce znika na
  tę jedną noc (nie wydłuża się do tygodnia).
- W oknie demon nie wysyła żadnych wybudzeń. Ciszę i okno sprawdza jeszcze raz
  według aktualnej konfiguracji, po przygotowaniu treści i tuż przed wysyłką
  (także po ponownej ocenie).
- Źródła `poczta`, `zulip`, `forgejo` i `plik` w oknie **zbierają** zdarzenia
  normalnie, a wybudzenia czekają w kolejce do końca okna. Po oknie wybudzenia
  zebrane w oknie wychodzą jako jedno łączne wybudzenie („wybudzenia zebrane w
  oknie ciszy (N), po kolei:”), do 24 000 znaków razem z nagłówkiem i
  separatorami; reszta w kolejnych. Te wybudzenia nie mają terminu ważności,
  więc cisza niczego nie unieważnia. Dopóki zebrane w oknie czekają (np. na
  ponowienie po błędzie wysyłki), późniejsze wybudzenia tej czujki czekają za
  nimi.
- Znane ograniczenie: dostawa jest „co najmniej raz”. Gdy wybudzenie (także
  łączne) zostanie przyjęte, a zapis stanu się nie uda i demon wystartuje od
  nowa, wyjdzie jeszcze raz, być może w innym składzie porcji. Każda część ma
  swoje `Dostawa: …`, więc odbiorca rozpozna powtórzenie po ID.
- Źródło `limity` w oknie nie tworzy sygnałów (historia zbiera się dalej).
  Sygnał, który czekał w kolejce, po oknie przechodzi zwykłą ponowną ocenę przed
  wysyłką; ma swój zwykły termin ważności (`waznosc`) – gdy minie w ciszy,
  wybudzenie jest porzucane, a nowy sygnał powstaje zwykłą drogą.
- Prognoza `limity` przy oknach ciszy: tempo zużycia i prognoza przy resecie
  liczą się tylko za czas poza oknami (historia obejmująca ciszę nie zaniża
  tempa, a cisza przed resetem nie zawyża prognozy). Czas użyteczny to czas do
  resetu minus cisza; sygnał powstaje tylko, gdy wynosi co najmniej
  `min_czas_uzyteczny` (domyślnie `"2h"`) i jest realna nadwyżka. Wymagana
  historia (`historia`) to czas poza ciszą: odcinki w całości w ciszy nie dają
  tempa. Sygnał podaje w osobnych polach czas użyteczny (`czas_uzyteczny`) i
  początek najbliższej ciszy przed resetem (`cisza_od`, twardy stop: nie
  zaczynać pracy, która nie skończy się przed nią).
- Bez okien wszystko działa i brzmi dokładnie jak wcześniej. Starsza
  `[czujka.cisza]` (godziny aktywności i szabat) działa niezależnie: w niej
  czujka w ogóle nie sprawdza źródła.
- `status` pokazuje okna, czy cisza trwa i do kiedy oraz kiedy następna;
  `czujka-botow test <plik> --cisza-na 2027-03-26` pokazuje granice okien od
  podanej daty (`RRRR-MM-DD` albo `RRRR-MM-DDTHH:MM`, w strefie pierwszego okna;
  z `Z` albo przesunięciem, np. `+01:00` lub `+0100`, w tej strefie) przez 8
  dni, niczego nie wysyłając.

## Polecenia

- `czujka-botow sprawdz <czujki.toml> [--bez-t3]` – składnia, plan przebiegów i
  okno ciszy, obecność kluczy Floty (bez wypisywania wartości), czy serwer konta
  jest w uprawnieniach usługi, czy obserwowany plik leży w katalogu bota, i
  istnienie wątku. Dla czujek ze `srodowisko` sprawdza `CZUJKA_T3_SRODOWISKA`
  (także w zainstalowanej usłudze) i flagę `--environment` tego polecenia.
  Sprawdza też, czy wybudzenie nie odpowie na pytanie do użytkownika
  (`--no-answer`).
- `czujka-botow test <czujki.toml> [--ostatnie N] [--czujka NAZWA]` – ocenia
  ostatnie N elementów (maile z 30 dni, wiadomości z Zulipa, zgłoszenia z
  Forgejo, pasujące linie pliku) i pokazuje wiadomość, którą dostałby bot. Dla
  `szabat` pokazuje N nadchodzących terminów. Nikogo nie budzi i nie zmienia
  stanu. Okna ciszy go nie wstrzymują, ale pokazuje ich stan teraz (czy cisza
  trwa i do kiedy, kiedy następna); poza oknem uwzględnia też `[czujka.cisza]`.
- `czujka-botow test <czujki.toml> --cisza-na RRRR-MM-DD[THH:MM] [--czujka
  NAZWA]`
  – granice okien ciszy (`okno_ciszy`) przez 8 dni od podanej daty, bez
  sprawdzania źródeł i bez wysyłki. Niemożliwa data albo godzina to błąd.
- `czujka-botow status` – puls demona, błędy plików i katalogu, konto i wątek
  każdej czujki, plan i okno ciszy (czy czujka jest w ciszy i do kiedy), stan
  czujek i kolejka wybudzeń (próby, następna próba, błąd albo czekanie na
  odpowiedź użytkownika). Dla źródła `limity` także każdy kolektor osobno: stan
  odczytu (czy plik albo odpowiedź dało się przeczytać, ostatnia próba i sukces)
  i wiek najnowszego pomiaru (udany odczyt starych danych to problem), odkryci
  dostawcy i okna oraz ostatnia ocena każdej puli.
- `czujka-botow porzuc <ID>` – usuwa niedoręczone wybudzenie z kolejki; tylko
  przy zatrzymanej usłudze (`systemctl --user stop czujka-botow`).
- `czujka-botow demon` – sam demon (zwykle uruchamia go systemd).

## Znane ograniczenia

- Poczta tylko przez IMAP z TLS (port z konfiguracji); bez OAuth, tylko hasło
  aplikacji. Nazwy folderów spoza ASCII (modified UTF-7) nie są kodowane.
- Zulip: kanał po nazwie – zmiana nazwy kanału na serwerze wymaga zmiany pliku.
  Bez wzmianek (`@`) i bez kilku kanałów w jednej czujce.
- Forgejo: jedno repozytorium na czujkę. Zgłoszenie przeniesione z innego
  repozytorium albo zaimportowane z dawną datą założenia może nie zostać uznane
  za nowe (lista jest czytana od najnowszych dat). Przy `zmiany`: zmiana treści
  nie ma autora, więc edycja opisu przez bota też go obudzi; usunięty komentarz
  i komentarz w zamkniętym zgłoszeniu nie budzą; wpis z sekundy odczytu nowego
  zgłoszenia może przyjść drugi raz jako komentarz.
- Plik budzi przy każdej zmianie niepustego zbioru pasujących linii, także gdy
  linii ubywa. Dowiązania są sprawdzane przed odczytem i po nim; podmiana
  dowiązania dokładnie w tej chwili nie jest wykluczona (odczyt i tak tylko w
  granicach uprawnień usługi).
- Wzorzec `wzorzec` (wyrażenie regularne z `czujki.toml`) jest wykonywany bez
  limitu czasu: niefortunne wyrażenie (np. zagnieżdżone kwantyfikatory jak
  `(a+)+`) na długiej linii może zablokować cały demon. Wzorce mają być proste.
- Godziny ciszy nie przechodzą przez północ (`22:00-06:00` trzeba zapisać jako
  aktywność `06:00-22:00`).
- Doręczenie jest „co najmniej raz” we wszystkich źródłach: awaria między
  przyjęciem wybudzenia przez T3 a zapisem stanu może dać powtórne wybudzenie z
  tym samym ID, a odbiorca nie ma deduplikacji (bot powinien rozpoznać powtórkę
  po ID).
- Limity: zaległe wycofania to najwyżej 100 pozycji na czujkę; przy większej
  liczbie najstarsze przepadają i takie okno zgłosi się ponownie dopiero przy
  istotnej zmianie albo po resecie. Numer wersji sygnału pochodzi z zegara:
  zmiana konta okna połączona z cofnięciem zegara może dać numer równy
  wcześniejszemu, więc zaległe wycofanie starej wersji mogłoby oznaczyć nowe
  zgłoszenie jako wycofane (skutek: najwyżej jedno dodatkowe wybudzenie z tą
  samą treścią po upływie `odstep`).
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

Testy używają atrap serwera IMAP, Zulipa, Forgejo, Jev, `t3`, `config.ts` i
zegara; nie łączą się z prawdziwymi usługami.
