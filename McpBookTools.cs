using System.ComponentModel;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using ModelContextProtocol.Server;

namespace Bokhvelv;

[McpServerToolType]
public class McpBookTools
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private static readonly HashSet<string> StopWords = new(StringComparer.OrdinalIgnoreCase)
    {
        "about", "after", "again", "also", "been", "being", "book", "books", "could", "from",
        "have", "into", "just", "more", "most", "over", "than", "that", "their", "there",
        "these", "they", "this", "through", "under", "very", "what", "when", "where", "which",
        "while", "with", "would", "your", "and", "are", "for", "the", "this", "was", "were",
        "you", "not", "but", "one", "two", "her", "his", "she", "him", "all", "out", "who",
        "from", "has", "had", "its", "our", "any", "can", "will", "about", "into", "then",
        "ikke", "eller", "dette", "denne", "disse", "det", "som", "med", "fra", "for", "har",
        "hun", "han", "seg", "sin", "sitt", "sine", "der", "hvor", "hva", "hvem", "hvis",
        "men", "kan", "skal", "vil", "ble", "blir", "etter", "under", "over", "mellom",
        "også", "bare", "noen", "alle", "både", "gjennom", "før", "ved", "til", "på", "i",
        "en", "et", "ei", "av", "om", "å", "de", "dem", "den", "det", "og"
    };

    [McpServerTool, Description("Søk i bokbiblioteket. Filtrer på tittel/tekst, forfatter, sjanger, serie, lest-status eller minimumsrating. Returnerer kompakte boktreff, ikke lokale filstier.")]
    public async Task<string> SearchBooks(
        LibraryStore store,
        [Description("Fritekstsøk i tittel, forfatter, sjanger, serie og beskrivelse.")] string? query = null,
        [Description("Filtrer på forfatternavn.")] string? author = null,
        [Description("Filtrer på sjanger.")] string? genre = null,
        [Description("Filtrer på serienavn.")] string? series = null,
        [Description("true for leste, false for uleste, null for alle.")] bool? read = null,
        [Description("Laveste rating fra 0 til 5.")] double? minimumRating = null,
        [Description("Maksimalt antall treff, 1–50.")] int limit = 20,
        [Description("Antall treff som skal hoppes over.")] int offset = 0)
    {
        var books = await store.GetLibraryBooksAsync();
        IEnumerable<Book> filtered = books;
        if (!string.IsNullOrWhiteSpace(query))
            filtered = filtered.Where(book => Contains(book.Title, query)
                || book.Authors.Any(value => Contains(value, query))
                || Contains(UsableGenre(book), query) || Contains(book.Series, query)
                || Contains(book.Description, query));
        if (!string.IsNullOrWhiteSpace(author))
            filtered = filtered.Where(book => book.Authors.Any(value => Contains(value, author)));
        if (!string.IsNullOrWhiteSpace(genre))
            filtered = filtered.Where(book => Contains(UsableGenre(book), genre));
        if (!string.IsNullOrWhiteSpace(series))
            filtered = filtered.Where(book => Contains(book.Series, series));
        if (read.HasValue)
            filtered = filtered.Where(book => book.Read == read.Value);
        if (minimumRating.HasValue)
            filtered = filtered.Where(book => book.Rating >= minimumRating.Value);

        var matches = filtered.OrderBy(book => book.Title, StringComparer.CurrentCultureIgnoreCase).ToList();
        var safeOffset = Math.Max(0, offset);
        var safeLimit = Math.Clamp(limit, 1, 50);
        return Json(new
        {
            totalMatches = matches.Count,
            offset = safeOffset,
            books = matches.Skip(safeOffset).Take(safeLimit).Select(Summary)
        });
    }

    [McpServerTool, Description("Finn én bok på ID, ISBN eller tittel og viser detaljene, inkludert beskrivelse, sidetall, format, lesestatus, leseår og rating.")]
    public async Task<string> GetBook(
        LibraryStore store,
        [Description("Bok-ID, ISBN eller hele/deler av tittelen.")] string lookup)
    {
        if (string.IsNullOrWhiteSpace(lookup))
            return Json(new { error = "Oppgi bok-ID, ISBN eller tittel." });

        var books = await store.GetLibraryBooksAsync();
        var isbn = Regex.Replace(lookup, @"\D", "");
        var exact = books.FirstOrDefault(book => book.Id.Equals(lookup, StringComparison.OrdinalIgnoreCase))
            ?? books.FirstOrDefault(book => isbn.Length >= 10
                && Regex.Replace(book.Isbn ?? "", @"\D", "").Equals(isbn, StringComparison.Ordinal));
        if (exact is not null)
            return Json(new { book = Details(exact) });

        var matches = books.Where(book => Contains(book.Title, lookup)
                || book.Authors.Any(author => Contains(author, lookup)))
            .OrderBy(book => book.Title, StringComparer.CurrentCultureIgnoreCase)
            .Take(10)
            .Select(Details)
            .ToList();
        return Json(new { matches, message = matches.Count == 0 ? "Fant ingen bok." : "Velg riktig tittel dersom flere bøker samsvarer." });
    }

    [McpServerTool, Description("Oppsummer lesestatus og lesesider per år, formater, sjangre, forfattere, serier og manglende metadata.")]
    public async Task<string> GetReadingStatistics(LibraryStore store)
    {
        var books = await store.GetLibraryBooksAsync();
        var readBooks = books.Where(book => book.Read).ToList();
        var byYear = readBooks.Where(book => book.ReadYear.HasValue)
            .GroupBy(book => book.ReadYear!.Value)
            .OrderByDescending(group => group.Key)
            .Select(group => new
            {
                year = group.Key,
                books = group.Count(),
                knownPages = group.Where(book => book.PageCount is > 0).Sum(book => (long)book.PageCount!.Value),
                booksWithoutPageCount = group.Count(book => book.PageCount is not > 0)
            }).ToList();

        return Json(new
        {
            totalBooks = books.Count,
            uniqueTitleAuthorPairs = books.Select(BookKey).Distinct(StringComparer.OrdinalIgnoreCase).Count(),
            read = readBooks.Count,
            unread = books.Count - readBooks.Count,
            readWithoutYear = readBooks.Count(book => !book.ReadYear.HasValue),
            totalKnownPages = books.Where(book => book.PageCount is > 0).Sum(book => (long)book.PageCount!.Value),
            readKnownPages = readBooks.Where(book => book.PageCount is > 0).Sum(book => (long)book.PageCount!.Value),
            ebooks = books.Count(book => book.Format is BookFormat.Ebook or BookFormat.Both),
            physicalBooks = books.Count(book => book.Format is BookFormat.Physical or BookFormat.Both),
            genres = CountBy(books, UsableGenre),
            mostReadAuthors = CountBy(readBooks, book => book.Authors.FirstOrDefault() ?? ""),
            series = books.Where(book => !string.IsNullOrWhiteSpace(book.Series))
                .GroupBy(book => book.Series.Trim(), StringComparer.OrdinalIgnoreCase)
                .OrderByDescending(group => group.Count())
                .Select(group => new { name = group.Key, books = group.Count(), read = group.Count(book => book.Read) })
                .Take(30),
            byYear
        });
    }

    [McpServerTool, Description("Anbefal uleste bøker basert på brukerens høytratede/leste bøker, beskrivelser, sjangre, forfattere og valgfri smakstekst eller favorittitler.")]
    public async Task<string> RecommendBooks(
        LibraryStore store,
        [Description("Valgfritt: beskriv hva du liker, for eksempel mørk fantasy, humor eller langsomme mysterier.")] string? preferences = null,
        [Description("Valgfrie favorittitler som skal brukes som tydelige smaksreferanser.")] string[]? favoriteTitles = null,
        [Description("Om leste bøker skal utelates fra forslagene.")] bool excludeRead = true,
        [Description("Antall anbefalinger, 1–20.")] int limit = 10)
    {
        var books = await store.GetLibraryBooksAsync();
        var explicitFavorites = (favoriteTitles ?? [])
            .Select(title => books.FirstOrDefault(book => Contains(book.Title, title)))
            .Where(book => book is not null)
            .Cast<Book>()
            .ToList();
        var seeds = explicitFavorites
            .Concat(books.Where(book => book.Rating is >= 4))
            .DistinctBy(book => book.Id)
            .ToList();
        var basis = seeds.Count > 0
            ? seeds
            : books.Where(book => book.Read).ToList();
        var preferredAuthors = basis.SelectMany(book => book.Authors).Select(Normalize)
            .Where(value => value.Length > 0).ToHashSet(StringComparer.Ordinal);
        var preferredGenres = basis.Select(book => Normalize(UsableGenre(book)))
            .Where(value => value.Length > 0).ToHashSet(StringComparer.Ordinal);
        var preferredSeries = basis.Select(book => Normalize(book.Series))
            .Where(value => value.Length > 0).ToHashSet(StringComparer.Ordinal);
        var profileTokens = Tokenize(string.Join(' ', basis.Select(book =>
            $"{book.Title} {UsableGenre(book)} {book.Series} {string.Join(' ', book.Authors)} {book.Description}")));
        var preferenceTokens = Tokenize(preferences ?? "");
        var exclusions = basis.Select(book => book.Id).ToHashSet(StringComparer.Ordinal);

        var ranked = books.Where(book => (!excludeRead || !book.Read) && !exclusions.Contains(book.Id))
            .Select(book =>
            {
                var reasons = new List<string>();
                var score = 0d;
                if (book.Authors.Any(author => preferredAuthors.Contains(Normalize(author))))
                {
                    score += 4;
                    reasons.Add("forfatter du ofte leser");
                }
                if (preferredGenres.Contains(Normalize(UsableGenre(book))) && !string.IsNullOrWhiteSpace(UsableGenre(book)))
                {
                    score += 3;
                    reasons.Add($"sjangeren {UsableGenre(book)}");
                }
                if (preferredSeries.Contains(Normalize(book.Series)) && !string.IsNullOrWhiteSpace(book.Series))
                {
                    score += 3;
                    reasons.Add($"serien {book.Series}");
                }

                var candidateTokens = Tokenize($"{book.Title} {UsableGenre(book)} {book.Series} {book.Description}");
                var profileOverlap = candidateTokens.Intersect(profileTokens, StringComparer.Ordinal).Count();
                var preferenceOverlap = candidateTokens.Intersect(preferenceTokens, StringComparer.Ordinal).Count();
                score += Math.Min(profileOverlap, 12) * 0.35;
                score += Math.Min(preferenceOverlap, 12) * 1.5;
                if (preferenceOverlap > 0)
                    reasons.Add("tema og ord som samsvarer med smaksteksten");
                if (profileOverlap >= 2)
                    reasons.Add("beskrivelsen ligner bøker du har lest eller likt");

                return new
                {
                    book,
                    score,
                    reason = reasons.Count == 0 ? "likner på samlingen din i sjanger og bokdetaljer" : string.Join("; ", reasons)
                };
            })
            .Where(item => item.score > 0)
            .OrderByDescending(item => item.score)
            .ThenBy(item => item.book.Title, StringComparer.CurrentCultureIgnoreCase)
            .Take(Math.Clamp(limit, 1, 20))
            .Select(item => new
            {
                id = item.book.Id,
                item.book.Title,
                authors = item.book.Authors,
                genre = UsableGenre(item.book),
                item.book.Series,
                item.book.PageCount,
                item.book.Rating,
                reason = item.reason,
                description = Excerpt(item.book.Description, 500)
            })
            .ToList();

        return Json(new
        {
            basedOn = explicitFavorites.Count > 0
                ? "favorittitler og bøker med rating på minst 4"
                : seeds.Count > 0
                    ? "bøker med rating på minst 4"
                    : basis.Count > 0
                        ? "bøker markert som lest (svakere signal enn en rating)"
                        : "bare smaksteksten og bibliotekets metadata",
            preference = preferences,
            recommendations = ranked,
            message = ranked.Count == 0
                ? "Fant ingen tydelige treff. Legg til favorittitler, ratinger eller en mer konkret smakstekst."
                : null
        });
    }

    [McpServerTool, Description("Vis lesekøen i lagret rekkefølge, inkludert forfatter, sjanger og sidetall. Brukes også for å foreslå neste bok.")]
    public async Task<string> GetReadingQueue(
        LibraryStore store,
        [Description("Maks antall bøker som returneres, 1–50.")] int limit = 20)
    {
        var queue = await store.GetReadingQueueAsync();
        return Json(new
        {
            total = queue.Count,
            nextBook = queue.FirstOrDefault() is { } first ? Summary(first) : null,
            books = queue.Take(Math.Clamp(limit, 1, 50)).Select(Summary)
        });
    }

    [McpServerTool, Description("Vis framdrift i én serie eller finn serier med både leste og uleste bøker. Sorterer titler alfabetisk; bokrekkefølge må bekreftes mot utgavene.")]
    public async Task<string> GetSeriesProgress(
        LibraryStore store,
        [Description("Valgfritt serienavn for oppslag i én serie.")] string? series = null,
        [Description("Maks serier som returneres når series ikke er angitt, 1–50.")] int limit = 20)
    {
        var books = await store.GetLibraryBooksAsync();
        var seriesBooks = books.Where(book => !string.IsNullOrWhiteSpace(book.Series));
        if (!string.IsNullOrWhiteSpace(series))
            seriesBooks = seriesBooks.Where(book => Contains(book.Series, series));
        var groups = seriesBooks.GroupBy(book => book.Series.Trim(), StringComparer.OrdinalIgnoreCase)
            .Select(group => new
            {
                name = group.Key,
                totalBooks = group.Count(),
                read = group.Count(book => book.Read),
                unread = group.Count(book => !book.Read),
                books = group.OrderBy(book => book.Title, StringComparer.CurrentCultureIgnoreCase)
                    .Select(book => new { book.Title, authors = book.Authors, book.Read, book.ReadYear, book.PageCount })
            })
            .OrderByDescending(group => group.unread > 0 && group.read > 0)
            .ThenBy(group => group.name, StringComparer.CurrentCultureIgnoreCase)
            .Take(Math.Clamp(limit, 1, 50))
            .ToList();
        return Json(new { series = groups, total = groups.Count });
    }

    [McpServerTool, Description("Vis ønskelister og bøkene som står på dem.")]
    public async Task<string> GetWishlists(LibraryStore store)
    {
        var lists = (await store.GetWishlistsAsync())
            .GroupBy(item => item.Title, StringComparer.OrdinalIgnoreCase)
            .Select(group => new
            {
                title = group.Key,
                count = group.Count(),
                books = group.Select(item => new { item.BookTitle, item.Author, item.Note, item.CreatedAt })
            })
            .OrderBy(group => group.title, StringComparer.CurrentCultureIgnoreCase);
        return Json(new { wishlists = lists });
    }

    [McpServerTool, Description("Finn hull i bokbiblioteket: manglende sidetall/beskrivelse, bøker uten avklart series status og bøker uten Open Library-treff. Returnerer eksempler som kan undersøkes.")]
    public async Task<string> GetLibraryGaps(LibraryStore store)
    {
        var books = await store.GetLibraryBooksAsync();
        var unmatched = (await store.GetOpenLibraryUnmatchedIdsAsync()).ToHashSet(StringComparer.Ordinal);
        return Json(new
        {
            totalBooks = books.Count,
            missingPageCount = books.Count(book => book.PageCount is not > 0),
            missingDescription = books.Count(book => string.IsNullOrWhiteSpace(book.Description)),
            seriesNotReviewed = books.Count(book => string.IsNullOrWhiteSpace(book.Series) && !book.NoSeries),
            noOpenLibraryMatch = unmatched.Count,
            booksWithoutPages = books.Where(book => book.PageCount is not > 0).Take(50).Select(Summary),
            booksWithoutDescription = books.Where(book => string.IsNullOrWhiteSpace(book.Description)).Take(30).Select(Summary),
            seriesNotReviewedExamples = books.Where(book => string.IsNullOrWhiteSpace(book.Series) && !book.NoSeries)
                .Take(30).Select(Summary),
            openLibraryUnmatched = books.Where(book => unmatched.Contains(book.Id)).Take(30).Select(Summary)
        });
    }

    private static string Json<T>(T value) => JsonSerializer.Serialize(value, JsonOptions);

    private static bool Contains(string? value, string? query) =>
        !string.IsNullOrWhiteSpace(value)
        && !string.IsNullOrWhiteSpace(query)
        && value.Contains(query.Trim(), StringComparison.OrdinalIgnoreCase);

    private static string Normalize(string? value) =>
        Regex.Replace((value ?? "").Normalize(NormalizationForm.FormKC).Trim().ToLowerInvariant(), @"\s+", " ");

    private static string UsableGenre(Book book) =>
        book.Genre.StartsWith("franchise:", StringComparison.OrdinalIgnoreCase)
        || book.Genre.StartsWith("series:", StringComparison.OrdinalIgnoreCase)
        || book.Genre.StartsWith("serie:", StringComparison.OrdinalIgnoreCase)
            ? ""
            : book.Genre;

    private static HashSet<string> Tokenize(string value) =>
        Regex.Matches(value.ToLowerInvariant(), @"[\p{L}\p{N}]{3,}")
            .Select(match => match.Value)
            .Where(token => !StopWords.Contains(token) && !int.TryParse(token, out _))
            .ToHashSet(StringComparer.Ordinal);

    private static string BookKey(Book book) =>
        $"{Normalize(book.Title)}\u001e{string.Join('|', book.Authors.Select(Normalize).Order(StringComparer.Ordinal))}";

    private static object Summary(Book book) => new
    {
        book.Id,
        book.Title,
        authors = book.Authors,
        book.Isbn,
        genre = UsableGenre(book),
        book.Series,
        format = book.Format.ToString(),
        book.Read,
        book.ReadYear,
        book.PageCount,
        book.EpubPositions,
        book.Rating,
        hasDescription = !string.IsNullOrWhiteSpace(book.Description)
    };

    private static object Details(Book book) => new
    {
        book.Id,
        book.Title,
        authors = book.Authors,
        book.Isbn,
        genre = UsableGenre(book),
        book.Series,
        book.NoSeries,
        format = book.Format.ToString(),
        book.Read,
        book.ReadYear,
        book.PageCount,
        book.EpubPositions,
        book.Rating,
        book.Publisher,
        book.Description,
        book.CoverUrl,
        book.EbookFileName
    };

    private static object[] CountBy(IEnumerable<Book> books, Func<Book, string> selector) =>
        books.SelectMany(book => selector(book).Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
            .Where(label => label.Length > 0)
            .GroupBy(label => label, StringComparer.OrdinalIgnoreCase)
            .Select(group => new { name = group.Key, count = group.Count() })
            .OrderByDescending(group => group.count)
            .ThenBy(group => group.name, StringComparer.CurrentCultureIgnoreCase)
            .Take(20)
            .Cast<object>()
            .ToArray();

    private static string Excerpt(string? value, int maxLength)
    {
        var text = (value ?? "").Trim();
        return text.Length <= maxLength ? text : $"{text[..maxLength].TrimEnd()}…";
    }
}
