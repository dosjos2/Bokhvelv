using System.Net;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Caching.Memory;

namespace Bokhvelv;

public sealed record GoodreadsBook(
    string Title,
    List<string> Authors,
    string Isbn,
    string Genre,
    string CoverUrl,
    string Description,
    string Publisher,
    int? PageCount,
    string Series,
    int? SeriesNumber);

public sealed partial class GoodreadsService(HttpClient http, IMemoryCache cache)
{
    private const string BaseUrl = "https://www.goodreads.com";
    private const string BlockedKey = "goodreads:blocked";
    private static readonly SemaphoreSlim Throttle = new(1, 1);
    private static DateTime NextRequestAt = DateTime.MinValue;

    public async Task<GoodreadsBook?> FindAsync(Book book, CancellationToken cancellationToken = default)
    {
        var isbn = new string((book.Isbn ?? "").Where(char.IsDigit).ToArray());
        var cacheKey = $"goodreads:{(isbn.Length > 0 ? isbn : Normalize(book.Title) + Normalize(book.Authors?.FirstOrDefault()))}";
        if (cache.TryGetValue(cacheKey, out GoodreadsBook? cached))
            return cached;

        GoodreadsBook? result = null;
        if (isbn.Length is 10 or 13)
            result = await FetchBookAsync($"{BaseUrl}/book/isbn/{isbn}", null, cancellationToken);
        if (result is null && !string.IsNullOrWhiteSpace(book.Title))
            result = await SearchAsync(book, cancellationToken);

        cache.Set(cacheKey, result, TimeSpan.FromHours(6));
        return result;
    }

    private async Task<GoodreadsBook?> SearchAsync(Book book, CancellationToken cancellationToken)
    {
        var title = TrailingVolume().Replace(book.Title, "").Trim();
        var author = book.Authors?.FirstOrDefault() ?? "";
        var html = await GetHtmlAsync($"{BaseUrl}/search?q={Uri.EscapeDataString($"{title} {author}".Trim())}", cancellationToken);
        if (html is null) return null;

        var paths = BookLink().Matches(html)
            .Select(match => match.Groups[1].Value)
            .Distinct(StringComparer.Ordinal)
            .Take(3)
            .ToList();
        foreach (var path in paths)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (await FetchBookAsync($"{BaseUrl}{path}", book, cancellationToken) is { } found)
                return found;
        }
        return null;
    }

    // When a book is supplied, the page must match its title and author to be accepted.
    private async Task<GoodreadsBook?> FetchBookAsync(string url, Book? expected, CancellationToken cancellationToken)
    {
        var html = await GetHtmlAsync(url, cancellationToken);
        var data = html is null ? null : ParseBook(html);
        if (data is null || expected is null) return data;

        var wantedTitle = Normalize(TrailingVolume().Replace(expected.Title, "").Trim());
        var foundTitle = Normalize(data.Title);
        if (wantedTitle.Length == 0 || foundTitle.Length == 0
            || !(foundTitle == wantedTitle || foundTitle.StartsWith(wantedTitle, StringComparison.Ordinal) || wantedTitle.StartsWith(foundTitle, StringComparison.Ordinal)))
            return null;

        var authors = (expected.Authors ?? []).Select(Normalize).Where(value => value.Length > 0).ToList();
        if (authors.Count == 0) return data;
        var foundAuthors = data.Authors.Select(Normalize).ToList();
        return authors.Any(wanted => foundAuthors.Any(found => found.Contains(wanted) || wanted.Contains(found))) ? data : null;
    }

    private async Task<string?> GetHtmlAsync(string url, CancellationToken cancellationToken)
    {
        if (cache.TryGetValue(BlockedKey, out _)) return null;

        await Throttle.WaitAsync(cancellationToken);
        try
        {
            var wait = NextRequestAt - DateTime.UtcNow;
            if (wait > TimeSpan.Zero) await Task.Delay(wait, cancellationToken);

            using var request = new HttpRequestMessage(HttpMethod.Get, url);
            request.Headers.UserAgent.ParseAdd("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36");
            request.Headers.AcceptLanguage.ParseAdd("en-US,en;q=0.9");
            using var response = await http.SendAsync(request, cancellationToken);
            NextRequestAt = DateTime.UtcNow.AddSeconds(1.5);
            if (response.StatusCode == HttpStatusCode.NotFound) return null;
            // Goodreads answers 202 with an empty body when its bot protection kicks in; back off for a while.
            if (response.StatusCode == HttpStatusCode.Accepted || response.StatusCode == HttpStatusCode.TooManyRequests)
            {
                cache.Set(BlockedKey, true, TimeSpan.FromMinutes(10));
                return null;
            }
            response.EnsureSuccessStatusCode();
            return await response.Content.ReadAsStringAsync(cancellationToken);
        }
        finally { Throttle.Release(); }
    }

    private static GoodreadsBook? ParseBook(string html)
    {
        var match = NextData().Match(html);
        if (!match.Success) return null;
        try
        {
            using var document = JsonDocument.Parse(match.Groups[1].Value);
            if (!document.RootElement.TryGetProperty("props", out var props)
                || !props.TryGetProperty("pageProps", out var pageProps)
                || !pageProps.TryGetProperty("apolloState", out var state))
                return null;

            // The requested book is the only Book entity with a details block and a title.
            JsonElement? bookElement = null;
            foreach (var property in state.EnumerateObject())
            {
                if (property.Name.StartsWith("Book:", StringComparison.Ordinal)
                    && property.Value.TryGetProperty("details", out _)
                    && property.Value.TryGetProperty("title", out _))
                {
                    bookElement = property.Value;
                    break;
                }
            }
            if (bookElement is not { } item) return null;

            var details = item.GetProperty("details");
            var authors = new List<string>();
            if (item.TryGetProperty("primaryContributorEdge", out var primary)
                && Resolve(state, primary, "node") is { } author
                && Text(author, "name") is { Length: > 0 } authorName)
                authors.Add(authorName);

            var series = "";
            int? seriesNumber = null;
            if (item.TryGetProperty("bookSeries", out var bookSeries))
            {
                var entries = bookSeries.ValueKind == JsonValueKind.Array ? bookSeries.EnumerateArray().ToList() : [bookSeries];
                foreach (var entry in entries)
                {
                    if (entry.ValueKind != JsonValueKind.Object || Resolve(state, entry, "series") is not { } seriesElement) continue;
                    series = Text(seriesElement, "title");
                    if (Regex.Match(Text(entry, "userPosition"), @"^\d+") is { Success: true } number && int.TryParse(number.Value, out var parsed) && parsed is > 0 and < 1000)
                        seriesNumber = parsed;
                    if (series.Length > 0) break;
                }
            }

            var genres = new List<string>();
            if (item.TryGetProperty("bookGenres", out var bookGenres) && bookGenres.ValueKind == JsonValueKind.Array)
                foreach (var entry in bookGenres.EnumerateArray())
                    if (entry.TryGetProperty("genre", out var genre) && Text(genre, "name") is { Length: > 0 } name)
                        genres.Add(name);

            var description = Text(item, "description({\"stripped\":true})");
            if (description.Length == 0)
                description = Regex.Replace(Regex.Replace(Text(item, "description"), @"<br\s*/?>", "\n"), "<[^>]+>", "");

            var isbn = Text(details, "isbn13");
            if (isbn.Length == 0) isbn = Text(details, "isbn");
            return new GoodreadsBook(
                Text(item, "title"),
                authors,
                isbn,
                GenreNormalizer.Normalize(string.Join(", ", genres)),
                Text(item, "imageUrl"),
                WebUtility.HtmlDecode(description).Trim(),
                Text(details, "publisher"),
                details.TryGetProperty("numPages", out var pages) && pages.ValueKind == JsonValueKind.Number && pages.TryGetInt32(out var count) && count > 0 ? count : null,
                series,
                seriesNumber);
        }
        catch (Exception exception) when (exception is JsonException or KeyNotFoundException or InvalidOperationException)
        {
            return null;
        }
    }

    private static JsonElement? Resolve(JsonElement state, JsonElement parent, string name)
    {
        if (!parent.TryGetProperty(name, out var child)) return null;
        if (child.ValueKind == JsonValueKind.Object && child.TryGetProperty("__ref", out var reference)
            && reference.GetString() is { } key && state.TryGetProperty(key, out var resolved))
            return resolved;
        return child.ValueKind == JsonValueKind.Object ? child : null;
    }

    private static string Text(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString()!.Trim() : "";

    private static string Normalize(string? value) =>
        string.Concat((value ?? "").Where(char.IsLetterOrDigit)).ToUpperInvariant();

    [GeneratedRegex("""<script id="__NEXT_DATA__"[^>]*>(.*?)</script>""", RegexOptions.Singleline)]
    private static partial Regex NextData();

    [GeneratedRegex("""href="(/book/show/[^"?]+)""")]
    private static partial Regex BookLink();

    [GeneratedRegex(@"\s*\(\d+\)\s*$")]
    private static partial Regex TrailingVolume();
}
