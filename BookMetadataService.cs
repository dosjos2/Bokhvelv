using System.IO.Compression;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Microsoft.Extensions.Caching.Memory;

namespace Bokhvelv;

public sealed class BookMetadataService(HttpClient http, IMemoryCache cache, GoodreadsService goodreads)
{
    // Open Library first; Goodreads fills whatever Open Library lacks (or everything, if there was no match).
    public async Task<Book?> RefreshWithGoodreadsFallbackAsync(Book book, CancellationToken cancellationToken = default)
    {
        Book? match = null;
        Exception? openLibraryError = null;
        try { match = await RefreshFromOpenLibraryAsync(book); }
        catch (Exception exception) when (exception is HttpRequestException or System.Text.Json.JsonException)
        { openLibraryError = exception; }

        var complete = match is not null
            && match.PageCount is > 0
            && !string.IsNullOrWhiteSpace(match.Genre)
            && !string.IsNullOrWhiteSpace(match.CoverUrl)
            && !string.IsNullOrWhiteSpace(match.Publisher)
            && !string.IsNullOrWhiteSpace(match.Series);
        if (complete) return match;

        GoodreadsBook? found = null;
        try { found = await goodreads.FindAsync(book, cancellationToken); }
        catch (Exception exception) when (exception is HttpRequestException or System.Text.Json.JsonException or TaskCanceledException && !cancellationToken.IsCancellationRequested)
        { }

        if (found is null)
        {
            if (match is null && openLibraryError is not null) throw openLibraryError;
            return match;
        }

        match ??= new Book();
        if (string.IsNullOrWhiteSpace(match.Isbn)) match.Isbn = found.Isbn;
        if (string.IsNullOrWhiteSpace(match.Genre)) match.Genre = found.Genre;
        if (string.IsNullOrWhiteSpace(match.CoverUrl)) match.CoverUrl = found.CoverUrl;
        if (string.IsNullOrWhiteSpace(match.Description)) match.Description = found.Description;
        if (string.IsNullOrWhiteSpace(match.Publisher)) match.Publisher = found.Publisher;
        if (match.PageCount is not > 0) match.PageCount = found.PageCount;
        if (string.IsNullOrWhiteSpace(match.Series)) match.Series = found.Series;
        return match;
    }
    public async Task<List<Book>> SearchAsync(string query, string? apiKey = null)
    {
        var result = await SearchWithSourceAsync(query, apiKey);
        return result.Books;
    }

    public async Task<BookSearchResult> SearchWithSourceAsync(string query, string? apiKey = null)
    {
        var normalizedQuery = query.Trim();
        var cacheKey = $"book-metadata:{normalizedQuery.ToUpperInvariant()}";
        var cached = await cache.GetOrCreateAsync(cacheKey, async entry =>
        {
            entry.AbsoluteExpirationRelativeToNow = TimeSpan.FromHours(6);
            return await SearchProvidersAsync(normalizedQuery, apiKey);
        });
        return cached ?? new BookSearchResult([], "none");
    }

    public async Task<List<Book>> SearchOpenLibraryOnlyAsync(string query)
    {
        if (string.IsNullOrWhiteSpace(query))
            return [];
        return await SearchOpenLibraryAsync(query.Trim());
    }

    private async Task<BookSearchResult> SearchProvidersAsync(string query, string? apiKey)
    {
        Exception? googleError = null;
        try
        {
            var books = await SearchGoogleBooksAsync(query, apiKey);
            if (books.Count > 0)
                return new BookSearchResult(books, "googlebooks");
        }
        catch (HttpRequestException exception)
        {
            googleError = exception;
        }

        try
        {
            var books = await SearchOpenLibraryAsync(query);
            if (books.Count > 0)
                return new BookSearchResult(books, "openlibrary");
            if (googleError is not null)
                throw new MetadataLookupException(
                    $"Google Books svarte med HTTP {GetStatusCode(googleError)}, og Open Library fant ingen treff. Prøv igjen senere.",
                    googleError);
            return new BookSearchResult([], "openlibrary");
        }
        catch (MetadataLookupException)
        {
            throw;
        }
        catch (Exception exception) when (exception is HttpRequestException or System.Text.Json.JsonException)
        {
            var googleMessage = googleError is null
                ? "Google Books svarte uten boktreff."
                : $"Google Books svarte med HTTP {GetStatusCode(googleError)}.";
            throw new MetadataLookupException(
                $"{googleMessage} Reserveoppslaget i Open Library feilet også. Prøv igjen senere.",
                new AggregateException(googleError ?? new InvalidOperationException(googleMessage), exception));
        }
    }

    private async Task<List<Book>> SearchGoogleBooksAsync(string query, string? apiKey)
    {
        var normalizedIsbn = new string(query.Where(char.IsDigit).ToArray());
        var searchTerm = normalizedIsbn.Length is 10 or 13 ? $"isbn:{normalizedIsbn}" : query;
        var url = $"https://www.googleapis.com/books/v1/volumes?q={Uri.EscapeDataString(searchTerm)}&maxResults=10";
        if (!string.IsNullOrWhiteSpace(apiKey))
            url += $"&key={Uri.EscapeDataString(apiKey)}";
        using var response = await http.GetAsync(url);
        response.EnsureSuccessStatusCode();
        var result = await response.Content.ReadFromJsonAsync<GoogleBooksResponse>();
        return result?.Items?.Select(item => new Book
        {
            Title = item.VolumeInfo?.Title ?? "",
            Authors = item.VolumeInfo?.Authors ?? [],
            Isbn = item.VolumeInfo?.IndustryIdentifiers?.FirstOrDefault(id => id.Type == "ISBN_13")?.Identifier
                ?? item.VolumeInfo?.IndustryIdentifiers?.FirstOrDefault()?.Identifier ?? "",
            Genre = GenreNormalizer.Normalize(string.Join(", ", item.VolumeInfo?.Categories ?? [])),
            CoverUrl = item.VolumeInfo?.ImageLinks?.Thumbnail?.Replace("http://", "https://") ?? "",
            Description = item.VolumeInfo?.Description ?? "",
            Publisher = item.VolumeInfo?.Publisher ?? "",
            PageCount = item.VolumeInfo?.PageCount
        }).Where(book => !string.IsNullOrWhiteSpace(book.Title)).ToList() ?? [];
    }

    private async Task<List<Book>> SearchOpenLibraryAsync(string query)
    {
        var isbn = new string(query.Where(char.IsDigit).ToArray());
        var queryString = isbn.Length > 0 && isbn.Length == query.Trim().Length
            ? $"isbn={Uri.EscapeDataString(isbn)}"
            : $"q={Uri.EscapeDataString(query)}";
        var result = await QueryOpenLibraryAsync(queryString);
        return result.Docs?.Select(ToBook).Where(book => !string.IsNullOrWhiteSpace(book.Title)).ToList() ?? [];
    }

    public async Task<Book?> RefreshFromOpenLibraryAsync(Book book)
    {
        var bookAuthors = book.Authors ?? new List<string>();
        string query;
        var isbn = new string((book.Isbn ?? "").Where(char.IsDigit).ToArray());
        if (isbn.Length > 0)
        {
            query = $"isbn={Uri.EscapeDataString(isbn)}";
        }
        else
        {
            var author = book.Authors?.FirstOrDefault() ?? "";
            query = $"title={Uri.EscapeDataString(book.Title)}";
            if (!string.IsNullOrWhiteSpace(author))
                query += $"&author={Uri.EscapeDataString(author)}";
        }

        var result = await QueryOpenLibraryAsync(query);
        var documents = result.Docs ?? [];
        OpenLibraryBook? match;
        if (isbn.Length > 0)
        {
            match = documents.FirstOrDefault(document =>
                document.Isbns?.Any(candidate =>
                {
                    var candidateDigits = new string(candidate.Where(char.IsDigit).ToArray());
                    return candidateDigits == isbn
                        || (isbn.Length == 10 && candidateDigits.Length == 13 && candidateDigits.EndsWith(isbn[^9..], StringComparison.Ordinal));
                }) == true);
        }
        else
        {
            var title = NormalizeMatchValue(book.Title);
            var authors = bookAuthors.Select(NormalizeMatchValue).Where(value => value.Length > 0).ToHashSet(StringComparer.Ordinal);
            match = documents.FirstOrDefault(document =>
                NormalizeMatchValue(document.Title) == title
                && (authors.Count == 0
                    || (document.Authors ?? []).Select(NormalizeMatchValue).Any(authors.Contains)));
        }

        return match is null ? null : ToBook(match);
    }

    public async IAsyncEnumerable<string> FindCoverCandidatesAsync(Book book)
    {
        var isbn = new string((book.Isbn ?? "").Where(char.IsDigit).ToArray());
        var title = NormalizeMatchValue(book.Title);
        var authors = (book.Authors ?? []).Select(NormalizeMatchValue).Where(value => value.Length > 0).ToHashSet(StringComparer.Ordinal);

        Book? openLibraryMatch = null;
        try { openLibraryMatch = await RefreshFromOpenLibraryAsync(book); }
        catch (Exception exception) when (exception is HttpRequestException or System.Text.Json.JsonException) { }
        if (!string.IsNullOrWhiteSpace(openLibraryMatch?.CoverUrl))
            yield return openLibraryMatch.CoverUrl;

        if (isbn.Length is 10 or 13)
            yield return $"https://covers.openlibrary.org/b/isbn/{isbn}-L.jpg?default=false";

        string? goodreadsCover = null;
        try { goodreadsCover = (await goodreads.FindAsync(book))?.CoverUrl; }
        catch (Exception exception) when (exception is HttpRequestException or System.Text.Json.JsonException or TaskCanceledException) { }
        if (!string.IsNullOrWhiteSpace(goodreadsCover))
            yield return goodreadsCover;

        string query = isbn.Length is 10 or 13
            ? isbn
            : $"intitle:{book.Title}" + (authors.Count > 0 ? $" inauthor:{book.Authors![0]}" : "");
        List<Book> googleBooks;
        try { googleBooks = await SearchGoogleBooksAsync(query, null); }
        catch (Exception exception) when (exception is HttpRequestException or System.Text.Json.JsonException) { yield break; }
        foreach (var candidate in googleBooks)
        {
            if (string.IsNullOrWhiteSpace(candidate.CoverUrl)) continue;
            var sameBook = NormalizeMatchValue(candidate.Title) == title
                && (authors.Count == 0 || candidate.Authors.Select(NormalizeMatchValue).Any(authors.Contains));
            if (isbn.Length is 10 or 13 || sameBook)
                yield return candidate.CoverUrl;
        }
    }

    public async Task<(double Rating, int Count)?> FindPopularityAsync(Book book, CancellationToken cancellationToken = default)
    {
        var isbn = new string((book.Isbn ?? "").Where(char.IsDigit).ToArray());
        var cacheKey = $"book-popularity:{(isbn.Length > 0 ? isbn : NormalizeMatchValue(book.Title) + NormalizeMatchValue(book.Authors?.FirstOrDefault()))}";
        if (cache.TryGetValue(cacheKey, out (double Rating, int Count)? cached))
            return cached;

        var result = await FindOpenLibraryPopularityAsync(book, isbn, cancellationToken);
        if (result is null)
            result = await FindGooglePopularityAsync(book, isbn, cancellationToken);
        cache.Set(cacheKey, result, TimeSpan.FromHours(6));
        return result;
    }

    private async Task<(double Rating, int Count)?> FindOpenLibraryPopularityAsync(Book book, string isbn, CancellationToken cancellationToken)
    {
        var title = NormalizeMatchValue(book.Title);
        var authors = (book.Authors ?? []).Select(NormalizeMatchValue).Where(value => value.Length > 0).ToHashSet(StringComparer.Ordinal);
        var query = isbn.Length is 10 or 13
            ? $"isbn={Uri.EscapeDataString(isbn)}"
            : $"title={Uri.EscapeDataString(book.Title)}" + (authors.Count > 0 ? $"&author={Uri.EscapeDataString(book.Authors![0])}" : "");
        using var searchRequest = new HttpRequestMessage(HttpMethod.Get, $"https://openlibrary.org/search.json?{query}&limit=5&fields=key,title,author_name");
        searchRequest.Headers.UserAgent.ParseAdd("Bokhvelv/1.0");
        using var searchResponse = await http.SendAsync(searchRequest, cancellationToken);
        searchResponse.EnsureSuccessStatusCode();
        var search = await searchResponse.Content.ReadFromJsonAsync<OpenLibrarySearchKeys>(cancellationToken);
        var work = search?.Docs?.FirstOrDefault(doc => !string.IsNullOrWhiteSpace(doc.Key)
            && (isbn.Length is 10 or 13
                || (NormalizeMatchValue(doc.Title) == title
                    && (authors.Count == 0 || (doc.Authors ?? []).Select(NormalizeMatchValue).Any(authors.Contains)))));
        if (work?.Key is null)
            return null;

        using var ratingsRequest = new HttpRequestMessage(HttpMethod.Get, $"https://openlibrary.org{work.Key}/ratings.json");
        ratingsRequest.Headers.UserAgent.ParseAdd("Bokhvelv/1.0");
        using var ratingsResponse = await http.SendAsync(ratingsRequest, cancellationToken);
        if (ratingsResponse.StatusCode == HttpStatusCode.NotFound)
            return null;
        ratingsResponse.EnsureSuccessStatusCode();
        var ratings = await ratingsResponse.Content.ReadFromJsonAsync<OpenLibraryRatings>(cancellationToken);
        return ratings?.Summary is { Average: > 0, Count: > 0 } summary
            ? (Math.Round(summary.Average.Value, 2), summary.Count.Value)
            : null;
    }

    private async Task<(double Rating, int Count)?> FindGooglePopularityAsync(Book book, string isbn, CancellationToken cancellationToken)
    {
        var title = NormalizeMatchValue(book.Title);
        var authors = (book.Authors ?? []).Select(NormalizeMatchValue).Where(value => value.Length > 0).ToHashSet(StringComparer.Ordinal);
        var term = isbn.Length is 10 or 13
            ? $"isbn:{isbn}"
            : $"intitle:{book.Title}" + (authors.Count > 0 ? $" inauthor:{book.Authors![0]}" : "");
        using var response = await http.GetAsync($"https://www.googleapis.com/books/v1/volumes?q={Uri.EscapeDataString(term)}&maxResults=5", cancellationToken);
        response.EnsureSuccessStatusCode();
        var result = await response.Content.ReadFromJsonAsync<GoogleBooksResponse>(cancellationToken);
        var info = result?.Items?.Select(item => item.VolumeInfo).FirstOrDefault(volume =>
            volume?.AverageRating is > 0 && volume.RatingsCount is > 0
            && (isbn.Length is 10 or 13
                || (NormalizeMatchValue(volume.Title) == title
                    && (authors.Count == 0 || (volume.Authors ?? []).Select(NormalizeMatchValue).Any(authors.Contains)))));
        return info is null ? null : (info.AverageRating!.Value, info.RatingsCount!.Value);
    }

    public async Task<string?> FindSeriesAsync(Book book, CancellationToken cancellationToken = default) =>
        (await FindSeriesInfoAsync(book, cancellationToken)).Series;

    public async Task<int?> FindSeriesNumberAsync(Book book, CancellationToken cancellationToken = default)
    {
        var (series, number) = await FindSeriesInfoAsync(book, cancellationToken);
        var wanted = NormalizeMatchValue(book.Series);
        var found = NormalizeMatchValue(series);
        return number is not null && wanted.Length > 0 && found.Length > 0 && (wanted.Contains(found) || found.Contains(wanted)) ? number : null;
    }

    private async Task<(string? Series, int? Number)> FindSeriesInfoAsync(Book book, CancellationToken cancellationToken)
    {
        var isbn = new string((book.Isbn ?? "").Where(char.IsDigit).ToArray());
        var cacheKey = $"book-series-info:{book.Series}:{(isbn.Length > 0 ? isbn : NormalizeMatchValue(book.Title) + NormalizeMatchValue(book.Authors?.FirstOrDefault()))}";
        if (cache.TryGetValue(cacheKey, out (string? Series, int? Number) cached))
            return cached;

        (string? Series, int? Number) result = (null, null);
        var failure = default(Exception);
        foreach (var source in new Func<Task<(string? Series, int? Number)>>[]
        {
            () => FindWikidataSeriesAsync(book, isbn, cancellationToken),
            () => FindOpenLibraryEditionSeriesAsync(book, isbn, cancellationToken),
            () => FindGoodreadsSeriesAsync(book, cancellationToken)
        })
        {
            try { result = await source(); }
            catch (Exception exception) when (exception is HttpRequestException or System.Text.Json.JsonException or TaskCanceledException && !cancellationToken.IsCancellationRequested)
            { failure = exception; }
            if (!string.IsNullOrWhiteSpace(result.Series)) break;
        }

        if (string.IsNullOrWhiteSpace(result.Series) && failure is not null)
            throw failure;
        cache.Set(cacheKey, result, TimeSpan.FromHours(6));
        return result;
    }

    private async Task<(string? Series, int? Number)> FindWikidataSeriesAsync(Book book, string isbn, CancellationToken cancellationToken)
    {
        static string Quote(string value) => value.Replace("\\", "\\\\").Replace("\"", "\\\"");
        var queries = new List<string>();
        if (isbn.Length == 13)
            queries.Add($"?book wdt:P212 \"{Quote(isbn)}\".");
        else if (isbn.Length == 10)
            queries.Add($"?book wdt:P957 \"{Quote(isbn)}\".");
        var author = book.Authors?.FirstOrDefault()?.Trim() ?? "";
        if (author.Contains(',')) author = string.Join(' ', author.Split(',', 2).Reverse().Select(part => part.Trim()));
        var bookTitle = Regex.Replace(book.Title ?? "", @"\s*\(\d+\)\s*$", "").Trim();
        if (bookTitle.Length > 0 && author.Length > 0)
            queries.Add($"?book rdfs:label \"{Quote(bookTitle)}\"@en. ?book wdt:P50 ?author. ?author rdfs:label ?authorLabel. FILTER(LANG(?authorLabel) = \"en\" && LCASE(STR(?authorLabel)) = \"{Quote(author.ToLowerInvariant())}\")");
        var wantedSeries = NormalizeMatchValue(book.Series);

        foreach (var pattern in queries)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var sparql = $"SELECT ?seriesLabel ?ord WHERE {{ {pattern} ?book p:P179 ?statement. ?statement ps:P179 ?series. OPTIONAL {{ ?statement pq:P1545 ?ord. }} SERVICE wikibase:label {{ bd:serviceParam wikibase:language \"en\". }} }} LIMIT 6";
            using var request = new HttpRequestMessage(HttpMethod.Get, $"https://query.wikidata.org/sparql?format=json&query={Uri.EscapeDataString(sparql)}");
            request.Headers.UserAgent.ParseAdd("Bokhvelv/1.0 (personal book library)");
            request.Headers.Accept.ParseAdd("application/sparql-results+json");
            using var response = await http.SendAsync(request, cancellationToken);
            response.EnsureSuccessStatusCode();
            using var document = await System.Text.Json.JsonDocument.ParseAsync(await response.Content.ReadAsStreamAsync(cancellationToken), cancellationToken: cancellationToken);
            var rows = new List<(string Series, int? Number)>();
            foreach (var binding in document.RootElement.GetProperty("results").GetProperty("bindings").EnumerateArray())
            {
                var cleaned = CleanSeriesName(binding.GetProperty("seriesLabel").GetProperty("value").GetString());
                if (cleaned.Length == 0 || Regex.IsMatch(cleaned, @"^Q\d+$")) continue;
                int? number = binding.TryGetProperty("ord", out var ord) && ParseOrdinal(ord.GetProperty("value").GetString()) is { } parsed ? parsed : null;
                rows.Add((cleaned, number));
            }
            var chosen = rows.Where(row => wantedSeries.Length > 0 && NormalizeMatchValue(row.Series) == wantedSeries).Cast<(string Series, int? Number)?>().FirstOrDefault()
                ?? rows.Where(row => row.Number is not null).Cast<(string Series, int? Number)?>().FirstOrDefault()
                ?? rows.Cast<(string Series, int? Number)?>().FirstOrDefault();
            if (chosen is { } found) return found;
        }
        return (null, null);
    }

    private static int? ParseOrdinal(string? value) =>
        Regex.Match(value ?? "", @"\d+") is { Success: true } match && int.TryParse(match.Value, out var number) && number is > 0 and < 1000 ? number : null;

    private async Task<(string? Series, int? Number)> FindOpenLibraryEditionSeriesAsync(Book book, string isbn, CancellationToken cancellationToken)
    {
        var editionPaths = new List<string>();
        if (isbn.Length is 10 or 13)
            editionPaths.Add($"/isbn/{isbn}.json");
        else if (!string.IsNullOrWhiteSpace(book.Title))
        {
            var bookTitle = Regex.Replace(book.Title, @"\s*\(\d+\)\s*$", "").Trim();
            var query = $"title={Uri.EscapeDataString(bookTitle)}" + (book.Authors?.FirstOrDefault() is { Length: > 0 } author ? $"&author={Uri.EscapeDataString(author)}" : "");
            var title = NormalizeMatchValue(bookTitle);
            var authors = (book.Authors ?? []).Select(NormalizeMatchValue).Where(value => value.Length > 0).ToHashSet(StringComparer.Ordinal);
            using var searchRequest = new HttpRequestMessage(HttpMethod.Get, $"https://openlibrary.org/search.json?{query}&limit=3&fields=title,author_name,edition_key");
            searchRequest.Headers.UserAgent.ParseAdd("Bokhvelv/1.0");
            using var searchResponse = await http.SendAsync(searchRequest, cancellationToken);
            searchResponse.EnsureSuccessStatusCode();
            var search = await searchResponse.Content.ReadFromJsonAsync<OpenLibraryEditionSearch>(cancellationToken);
            var match = search?.Docs?.FirstOrDefault(doc => NormalizeMatchValue(doc.Title) == title
                && (authors.Count == 0 || (doc.Authors ?? []).Select(NormalizeMatchValue).Any(authors.Contains)));
            editionPaths.AddRange((match?.EditionKeys ?? []).Take(3).Select(key => $"/books/{key}.json"));
        }

        foreach (var path in editionPaths)
        {
            cancellationToken.ThrowIfCancellationRequested();
            using var request = new HttpRequestMessage(HttpMethod.Get, $"https://openlibrary.org{path}");
            request.Headers.UserAgent.ParseAdd("Bokhvelv/1.0");
            using var response = await http.SendAsync(request, cancellationToken);
            if (response.StatusCode == HttpStatusCode.NotFound) continue;
            response.EnsureSuccessStatusCode();
            var edition = await response.Content.ReadFromJsonAsync<OpenLibraryEdition>(cancellationToken);
            foreach (var raw in edition?.Series ?? [])
            {
                var series = CleanSeriesName(raw);
                if (series.Length == 0) continue;
                var numberMatch = Regex.Match(raw, @"(?:--|;|,|#|:)\s*(?:book\s*|vol(?:ume)?\.?\s*|no\.?\s*|bok\s*)?(\d+)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
                return (series, numberMatch.Success ? ParseOrdinal(numberMatch.Groups[1].Value) : null);
            }
            await Task.Delay(TimeSpan.FromMilliseconds(400), cancellationToken);
        }
        return (null, null);
    }

    private async Task<(string? Series, int? Number)> FindGoodreadsSeriesAsync(Book book, CancellationToken cancellationToken)
    {
        var found = await goodreads.FindAsync(book, cancellationToken);
        return found is null || string.IsNullOrWhiteSpace(found.Series) ? (null, null) : (CleanSeriesName(found.Series), found.SeriesNumber);
    }

    private static string CleanSeriesName(string? value)
    {
        var text = (value ?? "").Trim();
        text = Regex.Replace(text, @"\s*(?:--|;|,|#|:)\s*(?:book\s*|vol(?:ume)?\.?\s*|no\.?\s*|bok\s*)?\d+.*$", "", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        text = Regex.Replace(text, @"\s+(?:series|serie)$", "", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        return text.Trim(' ', '.', ',', ';', '-');
    }

    private async Task<OpenLibraryResponse> QueryOpenLibraryAsync(string query)
    {
        var url = $"https://openlibrary.org/search.json?{query}&limit=10&fields=title,author_name,isbn,subject,cover_i,publisher,number_of_pages_median,series";
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.UserAgent.ParseAdd("Bokhvelv/1.0");
        using var response = await http.SendAsync(request);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<OpenLibraryResponse>() ?? new OpenLibraryResponse();
    }

    private static Book ToBook(OpenLibraryBook item) => new()
    {
        Title = item.Title ?? "",
        Authors = item.Authors ?? [],
        Isbn = item.Isbns?.FirstOrDefault(isbn => isbn.Length == 13) ?? item.Isbns?.FirstOrDefault() ?? "",
        Genre = GenreNormalizer.Normalize(string.Join(", ", item.Subjects ?? [])),
        CoverUrl = item.CoverId is > 0 ? $"https://covers.openlibrary.org/b/id/{item.CoverId}-M.jpg" : "",
        Publisher = item.Publishers?.FirstOrDefault() ?? "",
        PageCount = item.PageCount,
        Series = FindSeries(item)
    };

    private static string FindSeries(OpenLibraryBook item)
    {
        var franchise = item.Subjects?.FirstOrDefault(subject =>
            subject.StartsWith("franchise:", StringComparison.OrdinalIgnoreCase)
            || subject.StartsWith("series:", StringComparison.OrdinalIgnoreCase)
            || subject.StartsWith("serie:", StringComparison.OrdinalIgnoreCase));
        if (!string.IsNullOrWhiteSpace(franchise))
        {
            var separator = franchise.IndexOf(':');
            var franchiseName = separator >= 0
                ? Regex.Replace(franchise[(separator + 1)..].Trim().Replace('_', ' '), @"\s*-\s*", " ").Trim()
                : "";
            if (franchiseName.Length > 0)
                return franchiseName;
        }

        var listedSeries = item.Series?.FirstOrDefault(value => !string.IsNullOrWhiteSpace(value));
        if (!string.IsNullOrWhiteSpace(listedSeries))
            return listedSeries.Trim();

        var text = $"{item.Title}\n{item.Description}";
        var contextualMatch = Regex.Match(
            text,
            @"\b(?:in|from|part of|book\s+\d+\s+of|novel\s+in)\s+(?:the\s+)?(?<series>[^.!?;:,()\r\n]{2,80}?)\s+series\b",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        if (contextualMatch.Success)
            return contextualMatch.Groups["series"].Value.Trim();

        var numberedTitleMatch = Regex.Match(
            item.Title ?? "",
            @"[\(\[]\s*(?<series>[^()\[\],:]{2,80}?)\s*,?\s+(?:book|volume|vol\.?|#)\s*\d+\s*[\)\]]",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        if (numberedTitleMatch.Success)
            return numberedTitleMatch.Groups["series"].Value.Trim();

        var titleMatch = Regex.Match(
            item.Title ?? "",
            @"(?:^|[\(\[\-:])\s*(?:the\s+)?(?<series>[\p{L}\p{N}][\p{L}\p{N}'’&-]*(?:\s+[\p{L}\p{N}][\p{L}\p{N}'’&-]*){0,5})\s+series\b",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        return titleMatch.Success ? titleMatch.Groups["series"].Value.Trim() : "";
    }

    private static string NormalizeMatchValue(string? value) =>
        string.Concat((value ?? "").Where(char.IsLetterOrDigit)).ToUpperInvariant();

    private static string GetStatusCode(Exception exception) =>
        exception is HttpRequestException { StatusCode: { } status }
            ? ((int)status).ToString()
            : "ukjent";
}

public sealed record BookSearchResult(List<Book> Books, string Source);
public sealed class MetadataLookupException(string message, Exception innerException) : Exception(message, innerException);

public static class EpubMetadata
{
    public static async Task<Book> ReadAsync(IFormFile file, string name)
    {
        await using var stream = file.OpenReadStream();
        using var archive = new ZipArchive(stream, ZipArchiveMode.Read);
        var container = archive.GetEntry("META-INF/container.xml");
        if (container is null) return new Book { Title = Path.GetFileNameWithoutExtension(name) };
        using var containerStream = container.Open();
        var containerXml = XDocument.Load(containerStream);
        var opfPath = containerXml.Descendants().FirstOrDefault(node => node.Name.LocalName == "rootfile")?.Attribute("full-path")?.Value;
        var opf = opfPath is null ? null : archive.GetEntry(opfPath);
        if (opf is null) return new Book { Title = Path.GetFileNameWithoutExtension(name) };
        using var opfStream = opf.Open();
        var xml = XDocument.Load(opfStream);
        string Text(string name) => xml.Descendants().FirstOrDefault(node => node.Name.LocalName == name)?.Value.Trim() ?? "";
        var identifier = xml.Descendants().Where(node => node.Name.LocalName == "identifier")
            .Select(node => node.Value.Trim()).FirstOrDefault(value => value.Replace("-", "").All(char.IsDigit) && value.Length >= 10) ?? "";
        var epubPages = xml.Descendants().FirstOrDefault(node => node.Name.LocalName == "meta"
            && ((string?)node.Attribute("property") == "page-count"
                || (string?)node.Attribute("name") == "calibre:pages"))?.Value
            ?? xml.Descendants().FirstOrDefault(node => node.Name.LocalName == "meta"
                && (string?)node.Attribute("property") == "page-count")?.Attribute("content")?.Value;
        int? pages = int.TryParse(epubPages, out var count) ? count : null;
        return new Book
        {
            Title = Text("title"),
            Authors = xml.Descendants().Where(node => node.Name.LocalName == "creator").Select(node => node.Value.Trim()).Where(value => value.Length > 0).ToList(),
            Isbn = identifier,
            Description = Text("description"),
            Publisher = Text("publisher"),
            PageCount = pages
        };
    }
}

public sealed class GoogleBooksResponse { public List<GoogleBookItem>? Items { get; set; } }
public sealed class GoogleBookItem { public GoogleVolumeInfo? VolumeInfo { get; set; } }
public sealed class GoogleVolumeInfo
{
    public string? Title { get; set; }
    public List<string>? Authors { get; set; }
    public string? Publisher { get; set; }
    public string? Description { get; set; }
    public int? PageCount { get; set; }
    public List<string>? Categories { get; set; }
    public List<GoogleIdentifier>? IndustryIdentifiers { get; set; }
    public GoogleImageLinks? ImageLinks { get; set; }
    public double? AverageRating { get; set; }
    public int? RatingsCount { get; set; }
}
public sealed class GoogleIdentifier { public string? Type { get; set; } public string? Identifier { get; set; } }
public sealed class GoogleImageLinks { public string? Thumbnail { get; set; } }

public sealed class OpenLibrarySearchKeys
{
    [JsonPropertyName("docs")]
    public List<OpenLibraryKeyDoc>? Docs { get; set; }
}

public sealed class OpenLibraryEditionSearch
{
    [JsonPropertyName("docs")]
    public List<OpenLibraryEditionDoc>? Docs { get; set; }
}

public sealed class OpenLibraryEditionDoc
{
    [JsonPropertyName("title")]
    public string? Title { get; set; }
    [JsonPropertyName("author_name")]
    public List<string>? Authors { get; set; }
    [JsonPropertyName("edition_key")]
    public List<string>? EditionKeys { get; set; }
}

public sealed class OpenLibraryEdition
{
    [JsonPropertyName("series")]
    public List<string>? Series { get; set; }
}

public sealed class OpenLibraryKeyDoc
{
    [JsonPropertyName("key")]
    public string? Key { get; set; }
    [JsonPropertyName("title")]
    public string? Title { get; set; }
    [JsonPropertyName("author_name")]
    public List<string>? Authors { get; set; }
}

public sealed class OpenLibraryRatings
{
    [JsonPropertyName("summary")]
    public OpenLibraryRatingsSummary? Summary { get; set; }
}

public sealed class OpenLibraryRatingsSummary
{
    [JsonPropertyName("average")]
    public double? Average { get; set; }
    [JsonPropertyName("count")]
    public int? Count { get; set; }
}

public sealed class OpenLibraryResponse
{
    [JsonPropertyName("docs")]
    public List<OpenLibraryBook>? Docs { get; set; }
}

public sealed class OpenLibraryBook
{
    [JsonPropertyName("title")]
    public string? Title { get; set; }
    [JsonPropertyName("author_name")]
    public List<string>? Authors { get; set; }
    [JsonPropertyName("isbn")]
    public List<string>? Isbns { get; set; }
    [JsonPropertyName("subject")]
    public List<string>? Subjects { get; set; }
    [JsonPropertyName("cover_i")]
    public int? CoverId { get; set; }
    [JsonPropertyName("publisher")]
    public List<string>? Publishers { get; set; }
    [JsonPropertyName("number_of_pages_median")]
    public int? PageCount { get; set; }
    [JsonPropertyName("series")]
    public List<string>? Series { get; set; }
    [JsonPropertyName("description")]
    public string? Description { get; set; }
}
