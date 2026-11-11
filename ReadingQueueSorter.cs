using System.Text.RegularExpressions;

namespace Bokhvelv;

// Rangerer lesekøen. Køen er én liste der Tier 1 er plass 1–100, Tier 2 er 101–200 og Tier 3 resten,
// så rekkefølgen avgjør hvilken tier en bok havner i.
public static partial class ReadingQueueSorter
{
    public static List<string> Sort(IReadOnlyList<Book> queue, IReadOnlyList<Book> library)
    {
        var readBooks = library.Where(book => book.Read).ToList();
        var seriesStats = library
            .Where(book => !string.IsNullOrWhiteSpace(book.Series))
            .GroupBy(book => Normalize(book.Series))
            .ToDictionary(group => group.Key, group => (Total: group.Count(), Read: group.Count(book => book.Read)));

        var authorWeights = new Dictionary<string, double>();
        var genreWeights = new Dictionary<string, double>();
        foreach (var book in readBooks)
        {
            var weight = RatingWeight(book.Rating);
            foreach (var author in book.Authors.Select(Normalize).Where(value => value.Length > 0))
                authorWeights[author] = authorWeights.GetValueOrDefault(author) + weight;
            foreach (var genre in Genres(book))
                genreWeights[genre] = genreWeights.GetValueOrDefault(genre) + weight;
        }
        var maxGenreWeight = genreWeights.Values.DefaultIfEmpty(0).Max();

        double Affinity(Book book)
        {
            var score = 0d;
            var authorSum = book.Authors.Select(Normalize).Sum(author => authorWeights.GetValueOrDefault(author));
            score += Math.Clamp(authorSum, -2, 5);
            var genres = Genres(book);
            if (genres.Count > 0 && maxGenreWeight > 0)
                score += 3 * genres.Average(genre => Math.Max(0, genreWeights.GetValueOrDefault(genre)) / maxGenreWeight);
            var seriesKey = Normalize(book.Series);
            if (seriesKey.Length > 0 && seriesStats.TryGetValue(seriesKey, out var stats) && stats.Read > 0)
                score += 1.5;
            return score;
        }

        bool IsContinuation(Book book, out double seriesScore)
        {
            seriesScore = 0;
            var key = Normalize(book.Series);
            if (key.Length == 0 || !seriesStats.TryGetValue(key, out var stats) || stats.Read == 0)
                return false;
            if (stats.Read < 2 && (double)stats.Read / stats.Total < 0.4)
                return false;
            seriesScore = Math.Min(stats.Read, 10) + 5.0 * stats.Read / stats.Total;
            return true;
        }

        var ranked = queue.Select(book =>
        {
            var continuation = IsContinuation(book, out var seriesScore);
            return new
            {
                Book = book,
                Current = book.IsCurrentlyReading,
                Continuation = continuation,
                SeriesScore = seriesScore,
                Affinity = Affinity(book)
            };
        }).ToList();

        return ranked
            .OrderByDescending(item => item.Current)
            .ThenByDescending(item => item.Continuation)
            .ThenByDescending(item => item.Continuation ? item.SeriesScore : 0)
            .ThenBy(item => item.Continuation ? Normalize(item.Book.Series) : "")
            .ThenBy(item => item.Continuation ? SeriesNumber(item.Book.Title) : 0)
            .ThenByDescending(item => item.Continuation ? 0 : item.Affinity)
            .ThenBy(item => item.Book.Title, StringComparer.CurrentCultureIgnoreCase)
            .Select(item => item.Book.Id)
            .ToList();
    }

    private static double RatingWeight(double? rating) => rating switch
    {
        null => 0.6,
        >= 4.5 => 1.2,
        >= 4 => 1,
        >= 3 => 0.5,
        >= 2 => 0,
        _ => -0.5
    };

    private static List<string> Genres(Book book) =>
        (book.Genre ?? "").Split([',', ';', '/'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Select(Normalize).Where(value => value.Length > 0).Distinct().ToList();

    private static int SeriesNumber(string title)
    {
        var match = SeriesNumberPattern().Match(title);
        return match.Success ? int.Parse(match.Value) : int.MaxValue;
    }

    private static string Normalize(string? value) => (value ?? "").Trim().ToLowerInvariant();

    [GeneratedRegex(@"(?<!\d)\d{1,2}(?!\d)")]
    private static partial Regex SeriesNumberPattern();
}
