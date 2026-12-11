# Bokhvelv

En privat, lokal bokoversikt bygget med ASP.NET Core 8. Biblioteket lagres i `App_Data`, og webgrensesnittet er tilgjengelig på localhost.

## Kjør lokalt

```powershell
cd .\Bokhvelv
dotnet run
```

Åpne URL-en som vises i terminalen. Data og importerte EPUB-filer lagres lokalt under `App_Data`; ta sikkerhetskopi av denne mappen.

## Konfigurasjon (`appsettings.json`)

`appsettings.json` og `appsettings.Development.json` ligger i `.gitignore` fordi de inneholder hemmeligheter. Opprett `appsettings.json` i prosjektmappen med disse egenskapene (`appsettings.Development.json` kan overstyre dem lokalt):

```json
{
  "Logging": { "LogLevel": { "Default": "Information", "Microsoft.AspNetCore": "Warning" } },
  "AllowedHosts": "*",
  "GoogleBooks": { "ApiKey": "" },
  "GoogleDrive": { "ClientId": "" },
  "Authentication": {
    "AllowedEmails": [ "dinadresse@gmail.com" ],
    "Google": { "ClientId": "", "ClientSecret": "" }
  },
  "Gmail": {
    "SmtpHost": "smtp.gmail.com",
    "SmtpPort": 587,
    "Username": "",
    "From": "",
    "AppPassword": ""
  },
  "Mcp": { "Enabled": true, "ApiKey": "" }
}
```

- `GoogleBooks:ApiKey`: API-nøkkel for Google Books-oppslag.
- `GoogleDrive:ClientId`: OAuth-klient-ID for Drive-import.
- `Authentication:AllowedEmails`, `Authentication:Google:ClientId` og `ClientSecret`: Google-innlogging og hvilke e-postadresser som får tilgang.
- `Gmail:*`: SMTP-oppsett for Send til Kindle.
- `Mcp:Enabled` (standard `true`) og `Mcp:ApiKey`: MCP-endepunktet for bokverktøy.

## Funksjoner

- **Fortløpende innlasting:** boklisten vises så snart bokdataene er hentet og bygges opp i porsjoner. Tellere og paneler på forsiden og i sidemenyen oppdateres etter hvert som de ulike datakildene svarer.

- **Bibliotek:** legg til og rediger bøker, søk og sorter (tittel, forfatter, sjanger, sidetall, rating), filtrer på lest/ulest, e-bok/fysisk/begge og Kindle, og grupper etter forfatter eller serie. Hold oversikt over utlån (hvem, når og frist).
- **Leser nå:** opptil tre bøker om gangen vises som en vifte av omslag. Fyll inn «Nåværende side» under «Vis bok» for å få en grønn fremdriftsbar. Du kan avslutte lesingen eller markere boken som lest.
- **Lesekø:** søk og filtrer på sjanger, serie og popularitetsrating, eller dra bøker mellom ti tiers. Bruk pilene eller «Flytt til…», sorter køen automatisk ut fra smaken din, og start lesingen direkte fra køen.
- **Bokforslag:** forslag til neste bok med matchprosent, begrunnelser og stemningsfilter. Velg «Mer av dette» eller «Mindre av dette» for å påvirke forslag basert på lignende forfattere, sjangre og serier.
- **Godkjenning og rangering:** nye bøker kan ligge til godkjenning, og bøker kan merkes som «ikke interessante». Egen rangeringsside.
- **Lister:** hold styr på ønskelisten og lag egne samlinger der bøker kan ligge i flere lister. Marker utvalgte e-bøker og send dem til en Kindle-adresse via Gmail.
- **Duplikatopprydding:** sammenlign like bokoppføringer side om side, velg metadataene som skal beholdes, og slå sammen lesehistorikk, køprioritet, EPUB-filer og samlingstilknytning.
- **Statistikk:** lest/ulest, sider lest per år, sider per dag og median sidetall i år, formater, forfattere og sjangre, med mulighet til å bla ned i tallene.
- **Metadata:** oppslag mot Google Books med Open Library som reserve, supplert med populæritet, serier og serienummer. Synk Open Library, og en egen side for bøker som mangler metadata eller sidetall. Skann ISBN-strekkoder med kamera.
- **Omslag:** omslagsbilder lagres lokalt i `App_Data/covers`, og manglende omslag hentes automatisk.
- **Import:** EPUB-filer fra maskinen eller Google Drive (mapper og undermapper), CSV fra regneark eller andre biblioteker, og Kindle-bokliste fra Amazon-CSV. Duplikater oppdages og hoppes over.
- **Eksport og sikkerhetskopi:** eksporter utvalgte bøker som CSV, last ned alle JSON-filene som zip, og gjenopprett fra zip eller JSON.
- **Innlogging og MCP:** valgfri innlogging med Google (begrenset til `Authentication:AllowedEmails`), og et MCP-endepunkt med bokverktøy som beskyttes med `Mcp:ApiKey`.

## Metadata og importbegrensninger

Google Books Books API brukes først for offentlige bokoppslag (ingen brukerkonto kreves for dette). Ved feil, rate limit eller ingen treff forsøker Bokhvelv Open Library automatisk. Resultater caches i seks timer for å redusere trafikk; Open Library ber om caching og fraråder bruk som bulk-backend. Google Books-dokumentasjonen beskriver API-nøkler/OAuth og volumsøk: <https://developers.google.com/books/docs/v1/using>.
For å sette opp Google Books API-nøkkel: opprett en nøkkel i Google Cloud, aktiver Books API for prosjektet, og fyll inn `GoogleBooks:ApiKey` i `appsettings.json`. Ikke del eller sjekk inn nøkkelen offentlig.

Amazon tilbyr ikke en generell offentlig API eller standard CSV-eksport for hele Kindle-biblioteket. Kindle-importen i Bokhvelv bruker derfor en CSV-fil du selv velger, med en tittelfeltkolonne (`title`, `book title`, `product title`, `product name` eller lignende); forfatter (`author`/`creator`) og ASIN er valgfrie. Importen lagrer ikke Amazon-innlogging. Hvis Amazon-filen ikke inneholder en bokliste, kan du lage en CSV med disse kolonnene fra din egen oversikt. Selve Kindle-bøkene lastes ikke ned; e-bokfiler må velges/lastes opp separat.

### Direkte import fra Google Drive

Drive-importen bruker en innebygd mappevisning som støtter rot-navigasjon, visning av filer og valg av flere mapper. Den går gjennom alle undermapper og importerer EPUB-filer fra de valgte mappene. Krever **Google Drive API** aktivert og en OAuth 2.0-klient av typen **Web application**. API-nøkkel, Google Picker API og project number trengs ikke. OAuth Client ID starter Google-innloggingen og gir appen et tilgangstoken etter ditt samtykke; det trengs ingen Client secret. I `appsettings.json`, fyll inn:

- `GoogleDrive:ClientId`: OAuth-klient-ID for webappen. Legg til appens opprinnelse under **Authorized JavaScript origins** (for standard `dotnet run`, vanligvis `https://localhost:7277`; bruk porten som står i terminalen).

Når du har logget inn og gitt lesetilgang, kan du navigere fra **Min disk**, velge én eller flere mapper og trykke **Importer valgte mapper**. EPUB-er i undermapper tas med, og overlappende valgte mapper gir ikke dobbelt import fra Drive-listingen. Tilgangstokenet brukes i nettleseren og lagres ikke av appen. Testbrukere kan måtte legges til i OAuth-samtykkeskjermen mens appen er i testmodus.

Open Library API: <https://openlibrary.org/developers/api>.

## Send til Kindle med Gmail

SMTP-verdiene kan fylles inn i `Gmail`-delen av `appsettings.json`:

```json
"Gmail": {
  "SmtpHost": "smtp.gmail.com",
  "SmtpPort": 587,
  "Username": "dinadresse@gmail.com",
  "From": "dinadresse@gmail.com",
  "AppPassword": "ditt-app-passord"
}
```

Google krever tofaktorautentisering for App Passwords, og anbefaler «Sign in with Google» når det er mulig: <https://support.google.com/mail/answer/185833>. Bruk bare en dedikert App Password, aldri hovedpassordet ditt. Ikke del eller sjekk inn `appsettings.json` etter at du har fylt inn hemmeligheter. Kindle-adressen må være godkjent som avsender i Amazon-innstillingene. Utsendingsfunksjonen legger bare ved EPUB-filer som er importert i Bokhvelv; batcher holdes konservativt under 20 MB med rom for e-postkoding.

EPUB-posisjoner er ikke en standardisert verdi i EPUB-filer og varierer mellom leseapper. Feltet kan fylles inn manuelt; ISBN, sidetall og annen metadata hentes når kilden har dem.

Appen er laget for personlig bruk og har ikke flerbrukerstøtte eller kryptert datalager; slå på Google-innlogging og sett opp tilgangsliste før du eksponerer den på internett. Kameraskanning krever kameratilgang, og BarcodeDetector-støtte varierer mellom nettlesere; ISBN kan også tastes inn manuelt.
