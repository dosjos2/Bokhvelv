using System.Text;
using System.Text.Json;

namespace Bokhvelv;

public sealed class LibraryStore(IWebHostEnvironment environment)
{
    private readonly string _dataDirectory = DataPaths.Resolve(environment);
    private readonly SemaphoreSlim _gate = new(1, 1);
    public const int MaxCurrentlyReading = 3;
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web) { WriteIndented = true };

    public async Task<List<Book>> GetBooksAsync()
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            await MigrateReadYearsAsync(books);
            var occurrences = await ReadAsync<ReadOccurrence>("read-history.json");
            foreach (var book in books)
            {
                var bookHistory = occurrences.Where(item => item.BookId == book.Id).ToList();
                book.ReadYears = bookHistory.Select(item => item.Year).ToList();
                book.ReadHistory = bookHistory.Select(item => new ReadHistoryEntry(item.Year, item.Month)).ToList();
                var currentRead = bookHistory.LastOrDefault(item => item.Year == book.ReadYear);
                if (currentRead is not null) book.ReadMonth = currentRead.Month;
            }
            var updated = NormalizeBooks(books);
            foreach (var book in books)
                book.Authors ??= [];
            if (updated)
                await WriteAsync("books.json", books);
            return books;
        }
        finally { _gate.Release(); }
    }

    public async Task<bool> SaveBookAsync(Book book)
    {
        await _gate.WaitAsync();
        try
        {
            NormalizeSeriesGenre(book);
            book.Genre = GenreNormalizer.Normalize(book.Genre);
            var books = await ReadAsync<Book>("books.json");
            await MigrateReadYearsAsync(books);
            NormalizeBooks(books);
            var index = books.FindIndex(existing => existing.Id == book.Id);
            if (index < 0 && book.Read && book.ReadYear is int newReadYear)
            {
                var history = await ReadAsync<ReadOccurrence>("read-history.json");
                history.Add(new ReadOccurrence(book.Id, newReadYear, book.ReadMonth));
                await WriteAsync("read-history.json", history);
                book.ReadYears = history.Where(item => item.BookId == book.Id).Select(item => item.Year).ToList();
                book.ReadHistory = history.Where(item => item.BookId == book.Id).Select(item => new ReadHistoryEntry(item.Year, item.Month)).ToList();
            }
            if (index >= 0)
            {
                var oldBook = books[index];
                var history = await ReadAsync<ReadOccurrence>("read-history.json");
                if (book.Read && book.ReadYear is int completedYear)
                {
                    var previousMonth = history.LastOrDefault(item => item.BookId == book.Id && item.Year == oldBook.ReadYear)?.Month ?? oldBook.ReadMonth;
                    if (!oldBook.Read || oldBook.ReadYear != completedYear)
                    {
                        var completedMonth = book.ReadMonth;
                        book.ReadMonth = completedMonth;
                        history.Add(new ReadOccurrence(book.Id, completedYear, completedMonth));
                    }
                    else if (book.ReadMonth is null && previousMonth is int savedMonth)
                    {
                        book.ReadMonth = savedMonth;
                    }
                    else if (book.ReadMonth is int editedMonth && editedMonth != previousMonth)
                    {
                        var eventIndex = history.FindLastIndex(item => item.BookId == book.Id && item.Year == completedYear);
                        if (eventIndex >= 0) history[eventIndex] = history[eventIndex] with { Month = editedMonth };
                    }
                }
                await WriteAsync("read-history.json", history);
                book.ReadYears = history.Where(item => item.BookId == book.Id).Select(item => item.Year).ToList();
                if (string.IsNullOrWhiteSpace(book.Series) && !string.IsNullOrWhiteSpace(books[index].Series))
                {
                    book.Series = books[index].Series;
                    book.NoSeries = false;
                }
                book.PendingApproval = books[index].PendingApproval;
                book.EbookPath ??= books[index].EbookPath;
                book.EbookFileName ??= books[index].EbookFileName;
                book.EpubLocation ??= books[index].EpubLocation;
                book.AdditionalEbookPaths = (books[index].AdditionalEbookPaths ?? new List<string>()).Concat(book.AdditionalEbookPaths ?? new List<string>())
                    .Where(path => !string.IsNullOrWhiteSpace(path) && !string.Equals(path, book.EbookPath, StringComparison.OrdinalIgnoreCase))
                    .Distinct(StringComparer.OrdinalIgnoreCase).ToList();
                book.ReadYears = (books[index].ReadYears ?? new List<int>()).Concat(book.ReadYears ?? new List<int>()).Distinct().Order().ToList();
                book.ReadHistory = history.Where(item => item.BookId == book.Id).Select(item => new ReadHistoryEntry(item.Year, item.Month)).ToList();
                book.PopularityRating ??= books[index].PopularityRating;
                book.PopularityCount ??= books[index].PopularityCount;
                book.PopularityCheckedAt ??= books[index].PopularityCheckedAt;
                book.SeriesCheckedAt ??= books[index].SeriesCheckedAt;
                book.SeriesNumberCheckedAt ??= books[index].SeriesNumberCheckedAt;
            }
            book.IsCurrentlyReading &= !book.Read && !book.NotInteresting && !book.PendingApproval;
            if (book.Read || book.CurrentPage is < 0) book.CurrentPage = null;
            if (book.PageCount is > 0 && book.CurrentPage > book.PageCount) book.CurrentPage = book.PageCount;
            if (book.IsCurrentlyReading
                && books.Count(other => other.Id != book.Id && other.IsCurrentlyReading && !other.Read) >= MaxCurrentlyReading)
                throw new InvalidOperationException($"Du kan ha opptil {MaxCurrentlyReading} bøker som «Leser nå». Avslutt lesingen av en annen bok først.");
            if (index < 0)
                books.Add(book);
            else
                books[index] = book;
            await WriteAsync("books.json", books);
            var unmatched = await ReadAsync<string>("openlibrary-unmatched.json");
            if (unmatched.RemoveAll(id => id == book.Id) > 0)
                await WriteAsync("openlibrary-unmatched.json", unmatched);
            return true;
        }
        finally { _gate.Release(); }
    }

    public async Task<bool> MarkReadAgainAsync(string id, int year, int? month = null)
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            var book = books.FirstOrDefault(item => item.Id == id);
            if (book is null) return false;
            var history = await ReadAsync<ReadOccurrence>("read-history.json");
            history.Add(new ReadOccurrence(id, year, month));
            await WriteAsync("read-history.json", history);
            book.Read = true; book.ReadYear = year; book.ReadMonth = month; book.IsCurrentlyReading = false; book.CurrentPage = null;
            await WriteAsync("books.json", books);
            return true;
        }
        finally { _gate.Release(); }
    }

    private async Task MigrateReadYearsAsync(List<Book> books)
    {
        var history = await ReadAsync<ReadOccurrence>("read-history.json");
        var changed = false;
        foreach (var book in books)
        {
            if (book.Read && book.ReadYear is int year && !history.Any(item => item.BookId == book.Id && item.Year == year))
            {
                history.Add(new ReadOccurrence(book.Id, year, book.ReadMonth));
                changed = true;
            }
        }
        if (changed) await WriteAsync("read-history.json", history);
    }

    public async Task<List<Book>> GetBooksPendingApprovalAsync()
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            return books.Where(book => book.PendingApproval).OrderBy(book => book.Title).ToList();
        }
        finally { _gate.Release(); }
    }

    public async Task<List<Book>> GetLibraryBooksAsync() =>
        (await GetBooksAsync()).Where(book => !book.PendingApproval && !book.NotInteresting).ToList();

    public async Task<bool> SetBookApprovalAsync(string id, bool approve, bool notInteresting = false)
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            var book = books.FirstOrDefault(existing => existing.Id == id && existing.PendingApproval);
            if (book is null)
                return false;
            if (approve)
            {
                var existingBook = books.FirstOrDefault(existing =>
                    existing.Id != book.Id
                    && !existing.PendingApproval
                    && string.Equals(BookKey(existing), BookKey(book), StringComparison.OrdinalIgnoreCase));
                if (existingBook is not null)
                {
                    MergeApprovedBook(existingBook, book);
                    books.Remove(book);
                    await WriteAsync("books.json", books);
                    return true;
                }
            }
            book.PendingApproval = false;
            book.NotInteresting = !approve && notInteresting;
            await WriteAsync("books.json", books);
            return true;
        }
        finally { _gate.Release(); }
    }

    public async Task<(List<Book> Imported, int Skipped, int Merged)> ImportBooksAsync(IEnumerable<Book> candidates)
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            NormalizeBooks(books);
            var imported = new List<Book>();
            var skipped = 0;
            var merged = 0;
            var mergedAny = false;
            foreach (var book in candidates)
            {
                if (string.IsNullOrWhiteSpace(book.Title))
                {
                    skipped++;
                    continue;
                }
                var duplicate = FindDuplicate(books, book);
                if (duplicate is not null)
                {
                    MergeDuplicate(duplicate, book);
                    merged++;
                    mergedAny = true;
                    continue;
                }
                NormalizeBook(book);
                book.Id = Guid.NewGuid().ToString("N");
                book.PendingApproval = true;
                book.NotInteresting = false;
                books.Add(book);
                imported.Add(book);
            }
            if (imported.Count > 0 || mergedAny)
                await WriteAsync("books.json", books);
            return (imported, skipped, merged);
        }
        finally { _gate.Release(); }
    }

    public async Task<Book?> FindDuplicateAsync(Book candidate, string? ignoreId = null)
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            return FindDuplicate(books.Where(book => book.Id != ignoreId), candidate);
        }
        finally { _gate.Release(); }
    }

    public async Task<int> SetPopularityAsync(IReadOnlyDictionary<string, (double Rating, int Count)> found, IEnumerable<string> checkedIds)
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            var checkedSet = checkedIds.ToHashSet(StringComparer.Ordinal);
            var now = DateTime.UtcNow;
            var updated = 0;
            foreach (var book in books.Where(book => checkedSet.Contains(book.Id)))
            {
                book.PopularityCheckedAt = now;
                if (found.TryGetValue(book.Id, out var popularity))
                {
                    book.PopularityRating = popularity.Rating;
                    book.PopularityCount = popularity.Count;
                    updated++;
                }
            }
            if (checkedSet.Count > 0)
                await WriteAsync("books.json", books);
            return updated;
        }
        finally { _gate.Release(); }
    }

    public async Task<int> SetSeriesAsync(IReadOnlyDictionary<string, string> found, IEnumerable<string> checkedIds)
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            var checkedSet = checkedIds.ToHashSet(StringComparer.Ordinal);
            var knownSeries = books
                .Where(book => !string.IsNullOrWhiteSpace(book.Series))
                .GroupBy(book => SeriesKey(book.Series!))
                .ToDictionary(group => group.Key, group => group.GroupBy(book => book.Series!).OrderByDescending(names => names.Count()).First().Key);
            var now = DateTime.UtcNow;
            var updated = 0;
            foreach (var book in books.Where(book => checkedSet.Contains(book.Id)))
            {
                book.SeriesCheckedAt = now;
                if (found.TryGetValue(book.Id, out var series) && string.IsNullOrWhiteSpace(book.Series) && !book.NoSeries)
                {
                    book.Series = knownSeries.GetValueOrDefault(SeriesKey(series), series);
                    updated++;
                }
            }
            if (checkedSet.Count > 0)
                await WriteAsync("books.json", books);
            return updated;
        }
        finally { _gate.Release(); }
    }

    public async Task<int> SetSeriesNumbersAsync(IReadOnlyDictionary<string, int> found, IEnumerable<string> checkedIds)
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            var checkedSet = checkedIds.ToHashSet(StringComparer.Ordinal);
            var now = DateTime.UtcNow;
            var updated = 0;
            foreach (var book in books.Where(book => checkedSet.Contains(book.Id)))
            {
                book.SeriesNumberCheckedAt = now;
                if (found.TryGetValue(book.Id, out var number)
                    && !System.Text.RegularExpressions.Regex.IsMatch(book.Title ?? "", $@"\({number}\)\s*$"))
                {
                    book.Title = $"{book.Title?.TrimEnd()} ({number})";
                    updated++;
                }
            }
            if (checkedSet.Count > 0)
                await WriteAsync("books.json", books);
            return updated;
        }
        finally { _gate.Release(); }
    }

    private static string SeriesKey(string value) =>
        string.Concat(System.Text.RegularExpressions.Regex.Replace(value, @"^(?:the|en|et|den|de)\s+", "", System.Text.RegularExpressions.RegexOptions.IgnoreCase).Where(char.IsLetterOrDigit)).ToUpperInvariant();

    public async Task<(int Imported, int Matched, int Skipped)> ImportKindleBooksAsync(
        IEnumerable<Book> candidates)
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            NormalizeBooks(books);
            var seen = new HashSet<string>(StringComparer.Ordinal);
            var imported = 0;
            var matched = 0;
            var skipped = 0;

            foreach (var candidate in candidates)
            {
                if (string.IsNullOrWhiteSpace(candidate.Title))
                {
                    skipped++;
                    continue;
                }

                var key = BookKey(candidate);
                if (!seen.Add(key))
                {
                    skipped++;
                    continue;
                }

                var existingBooks = books.Where(book =>
                    string.Equals(BookKey(book), key, StringComparison.OrdinalIgnoreCase)).ToList();
                if (existingBooks.Count > 0)
                {
                    foreach (var existing in existingBooks)
                    {
                        existing.IsKindle = true;
                        if (existing.Format == BookFormat.Physical)
                            existing.Format = BookFormat.Both;
                        if (string.IsNullOrWhiteSpace(existing.AmazonAsin))
                            existing.AmazonAsin = candidate.AmazonAsin;
                    }
                    matched++;
                    continue;
                }

                candidate.Id = Guid.NewGuid().ToString("N");
                candidate.Format = BookFormat.Ebook;
                candidate.IsKindle = true;
                candidate.PendingApproval = true;
                books.Add(candidate);
                imported++;
            }

            if (imported > 0 || matched > 0)
                await WriteAsync("books.json", books);
            return (imported, matched, skipped);
        }
        finally { _gate.Release(); }
    }

    public async Task<List<Book>> GetReadingQueueAsync()
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            foreach (var book in books)
                book.Authors ??= [];
            var unreadBooks = books.Where(book => !book.Read && !book.PendingApproval && !book.NotInteresting).ToList();
            var unreadById = unreadBooks.ToDictionary(book => book.Id, StringComparer.Ordinal);
            var storedIds = await ReadAsync<string>("reading-queue.json");
            var orderedIds = storedIds.Where(unreadById.ContainsKey).Distinct(StringComparer.Ordinal).ToList();
            var knownIds = orderedIds.ToHashSet(StringComparer.Ordinal);
            orderedIds.AddRange(unreadBooks.Where(book => knownIds.Add(book.Id)).Select(book => book.Id));
            var queue = orderedIds.Select(id => unreadById[id]).ToList();
            ResolveQueueTiers(queue);
            return queue.OrderBy(book => book.QueueTier).ToList();
        }
        finally { _gate.Release(); }
    }

    public const int QueueTierCount = 10;

    // De fire første tierne har 50 bøker hver, resten 84 hver. Siste tier tar overskuddet.
    public static int DefaultQueueTier(int index) =>
        index < 200 ? index / 50 : Math.Min(QueueTierCount - 1, 4 + (index - 200) / 84);

    private static void ResolveQueueTiers(List<Book> queue)
    {
        var assigned = queue.Where(book => book.QueueTier.HasValue).Select(book => book.QueueTier!.Value).ToList();
        var fallback = assigned.Count == 0 ? -1 : Math.Clamp(assigned.Max(), 0, QueueTierCount - 1);
        for (var i = 0; i < queue.Count; i++)
            queue[i].QueueTier = queue[i].QueueTier.HasValue
                ? Math.Clamp(queue[i].QueueTier!.Value, 0, QueueTierCount - 1)
                : fallback >= 0 ? fallback : DefaultQueueTier(i);
    }

    public async Task SaveReadingQueueAsync(IEnumerable<(string Id, int Tier)> requested)
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            var unread = books.Where(book => !book.Read && !book.PendingApproval && !book.NotInteresting)
                .ToDictionary(book => book.Id, StringComparer.Ordinal);
            var ordered = new List<Book>();
            var known = new HashSet<string>(StringComparer.Ordinal);
            foreach (var (id, tier) in requested)
            {
                if (!unread.TryGetValue(id, out var book) || !known.Add(id)) continue;
                book.QueueTier = Math.Clamp(tier, 0, QueueTierCount - 1);
                ordered.Add(book);
            }
            var rest = books.Where(book => unread.ContainsKey(book.Id) && known.Add(book.Id)).ToList();
            ordered.AddRange(rest);
            ResolveQueueTiers(ordered);
            ordered = ordered.OrderBy(book => book.QueueTier).ToList();
            await WriteAsync("reading-queue.json", ordered.Select(book => book.Id).ToList());
            await WriteAsync("books.json", books);
        }
        finally { _gate.Release(); }
    }

    public async Task<List<string>> GetOpenLibraryUnmatchedIdsAsync()
    {
        await _gate.WaitAsync();
        try { return await ReadAsync<string>("openlibrary-unmatched.json"); }
        finally { _gate.Release(); }
    }

    public async Task UpdateOpenLibraryUnmatchedAsync(
        IEnumerable<string> unmatchedIds,
        IEnumerable<string> matchedIds)
    {
        await _gate.WaitAsync();
        try
        {
            var ids = await ReadAsync<string>("openlibrary-unmatched.json");
            var matched = matchedIds.ToHashSet(StringComparer.Ordinal);
            ids.RemoveAll(id => matched.Contains(id));
            var known = ids.ToHashSet(StringComparer.Ordinal);
            foreach (var id in unmatchedIds)
                if (known.Add(id))
                    ids.Add(id);
            await WriteAsync("openlibrary-unmatched.json", ids);
        }
        finally { _gate.Release(); }
    }

    public async Task<(int Updated, int PagesUpdated)> ApplyOpenLibraryMetadataAsync(
        IReadOnlyDictionary<string, Book> metadataByBookId)
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            var seriesGenresNormalized = NormalizeBooks(books);
            var updated = 0;
            var pagesUpdated = 0;
            foreach (var book in books)
            {
                if (!metadataByBookId.TryGetValue(book.Id, out var metadata))
                    continue;

                NormalizeSeriesGenre(book);
                if (!book.Read && !string.IsNullOrWhiteSpace(metadata.Title))
                    book.Title = metadata.Title;
                if (metadata.Authors.Count > 0) book.Authors = metadata.Authors;
                if (!string.IsNullOrWhiteSpace(metadata.Isbn)) book.Isbn = metadata.Isbn;
                var metadataGenre = GenreNormalizer.Normalize(metadata.Genre);
                if (!string.IsNullOrWhiteSpace(metadataGenre)) book.Genre = metadataGenre;
                if (string.IsNullOrWhiteSpace(book.Series) && !string.IsNullOrWhiteSpace(metadata.Series))
                {
                    book.Series = metadata.Series;
                    book.NoSeries = false;
                }
                NormalizeBook(book);
                if (!string.IsNullOrWhiteSpace(metadata.CoverUrl)) book.CoverUrl = metadata.CoverUrl;
                if (!string.IsNullOrWhiteSpace(metadata.Publisher)) book.Publisher = metadata.Publisher;
                if (metadata.PageCount is > 0)
                {
                    book.PageCount = metadata.PageCount;
                    pagesUpdated++;
                }
                updated++;
            }

            if (updated > 0 || seriesGenresNormalized)
                await WriteAsync("books.json", books);
            return (updated, pagesUpdated);
        }
        finally { _gate.Release(); }
    }

    public async Task<int> UpdateCoverUrlsAsync(IReadOnlyDictionary<string, string> coverUrlsByBookId)
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            var updated = 0;
            foreach (var book in books)
            {
                if (coverUrlsByBookId.TryGetValue(book.Id, out var coverUrl) && book.CoverUrl != coverUrl)
                {
                    book.CoverUrl = coverUrl;
                    updated++;
                }
            }

            if (updated > 0)
                await WriteAsync("books.json", books);
            return updated;
        }
        finally { _gate.Release(); }
    }

    public async Task<int> SetMissingCoverUrlsAsync(IReadOnlyDictionary<string, string> coverUrlsByBookId, Func<string?, bool> isMissing)
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            var updated = 0;
            foreach (var book in books)
            {
                if (isMissing(book.CoverUrl) && coverUrlsByBookId.TryGetValue(book.Id, out var coverUrl))
                {
                    book.CoverUrl = coverUrl;
                    updated++;
                }
            }

            if (updated > 0)
                await WriteAsync("books.json", books);
            return updated;
        }
        finally { _gate.Release(); }
    }

    public async Task<bool> DeleteBookAsync(string id)
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            var book = books.FirstOrDefault(existing => existing.Id == id);
            if (book is null) return false;
            books.Remove(book);
            await WriteAsync("books.json", books);
            var unmatched = await ReadAsync<string>("openlibrary-unmatched.json");
            if (unmatched.RemoveAll(unmatchedId => unmatchedId == id) > 0)
                await WriteAsync("openlibrary-unmatched.json", unmatched);
            var collections = await ReadAsync<BookCollection>("book-collections.json");
            var collectionsChanged = false;
            foreach (var collection in collections)
                collectionsChanged |= collection.BookIds.RemoveAll(bookId => bookId == id) > 0;
            if (collectionsChanged) await WriteAsync("book-collections.json", collections);
            var feedback = await ReadAsync<SuggestionFeedback>("suggestion-feedback.json");
            if (feedback.RemoveAll(item => item.BookId == id) > 0)
                await WriteAsync("suggestion-feedback.json", feedback);
            if (!string.IsNullOrWhiteSpace(book.EbookPath))
            {
                var path = ResolveEbookPath(book.EbookPath);
                if (File.Exists(path)) File.Delete(path);
            }
            foreach (var additionalPath in book.AdditionalEbookPaths ?? [])
            {
                var path = ResolveEbookPath(additionalPath);
                if (File.Exists(path)) File.Delete(path);
            }
            return true;
        }
        finally { _gate.Release(); }
    }

    public async Task<List<Wishlist>> GetWishlistsAsync()
    {
        await _gate.WaitAsync();
        try { return await ReadAsync<Wishlist>("wishlists.json"); }
        finally { _gate.Release(); }
    }

    public async Task<List<BookCollection>> GetBookCollectionsAsync()
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            var ids = books.Select(book => book.Id).ToHashSet(StringComparer.Ordinal);
            var collections = await ReadAsync<BookCollection>("book-collections.json");
            foreach (var collection in collections)
                collection.BookIds = (collection.BookIds ?? []).Where(ids.Contains).Distinct(StringComparer.Ordinal).ToList();
            return collections;
        }
        finally { _gate.Release(); }
    }

    public async Task<BookCollection?> CreateBookCollectionAsync(string name)
    {
        await _gate.WaitAsync();
        try
        {
            var collections = await ReadAsync<BookCollection>("book-collections.json");
            if (collections.Any(item => string.Equals(item.Name.Trim(), name.Trim(), StringComparison.OrdinalIgnoreCase))) return null;
            var collection = new BookCollection { Name = name.Trim() };
            collections.Add(collection);
            await WriteAsync("book-collections.json", collections);
            return collection;
        }
        finally { _gate.Release(); }
    }

    public async Task<bool> RenameBookCollectionAsync(string id, string name)
    {
        await _gate.WaitAsync();
        try
        {
            var collections = await ReadAsync<BookCollection>("book-collections.json");
            if (collections.Any(item => item.Id != id && string.Equals(item.Name.Trim(), name.Trim(), StringComparison.OrdinalIgnoreCase))) return false;
            var collection = collections.FirstOrDefault(item => item.Id == id);
            if (collection is null) return false;
            collection.Name = name.Trim();
            await WriteAsync("book-collections.json", collections);
            return true;
        }
        finally { _gate.Release(); }
    }

    public async Task<bool> DeleteBookCollectionAsync(string id)
    {
        await _gate.WaitAsync();
        try
        {
            var collections = await ReadAsync<BookCollection>("book-collections.json");
            if (collections.RemoveAll(item => item.Id == id) == 0) return false;
            await WriteAsync("book-collections.json", collections);
            return true;
        }
        finally { _gate.Release(); }
    }

    public async Task<bool> SetBookCollectionMembershipAsync(string collectionId, string bookId, bool add)
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            if (add && !books.Any(book => book.Id == bookId && !book.PendingApproval && !book.NotInteresting)) return false;
            var collections = await ReadAsync<BookCollection>("book-collections.json");
            var collection = collections.FirstOrDefault(item => item.Id == collectionId);
            if (collection is null) return false;
            collection.BookIds ??= [];
            if (add && !collection.BookIds.Contains(bookId, StringComparer.Ordinal)) collection.BookIds.Add(bookId);
            if (!add) collection.BookIds.RemoveAll(id => id == bookId);
            await WriteAsync("book-collections.json", collections);
            return true;
        }
        finally { _gate.Release(); }
    }

    public async Task<bool> MergeDuplicateBooksAsync(MergeDuplicateBooksRequest request)
    {
        await _gate.WaitAsync();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            var keep = books.FirstOrDefault(book => book.Id == request.KeepBookId);
            var removeIds = request.RemoveBookIds.Where(id => !string.IsNullOrWhiteSpace(id) && id != request.KeepBookId)
                .Distinct(StringComparer.Ordinal).ToHashSet(StringComparer.Ordinal);
            if (keep is null || removeIds.Count == 0 || request.MergedBook is null) return false;
            var group = books.Where(book => book.Id == keep.Id || removeIds.Contains(book.Id)).ToList();
            if (group.Count != removeIds.Count + 1 || group.Any(book => book.PendingApproval || book.NotInteresting)
                || group.Any(book => !string.Equals(BookKey(book), BookKey(keep), StringComparison.OrdinalIgnoreCase))) return false;

            var merged = request.MergedBook;
            merged.Id = keep.Id;
            merged.Authors ??= [];
            merged.PendingApproval = false;
            merged.NotInteresting = false;
            merged.IsKindle = group.Any(book => book.IsKindle);
            var hasEbook = group.Any(book => book.Format is BookFormat.Ebook or BookFormat.Both);
            var hasPhysical = group.Any(book => book.Format is BookFormat.Physical or BookFormat.Both);
            merged.Format = hasEbook && hasPhysical ? BookFormat.Both : hasPhysical ? BookFormat.Physical : BookFormat.Ebook;

            var allEbookPaths = group.SelectMany(book => (book.AdditionalEbookPaths ?? []).Append(book.EbookPath ?? ""))
                .Where(path => !string.IsNullOrWhiteSpace(path)).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
            var primaryEbookPath = allEbookPaths.Contains(merged.EbookPath ?? "", StringComparer.OrdinalIgnoreCase)
                ? merged.EbookPath : allEbookPaths.FirstOrDefault();
            merged.EbookPath = primaryEbookPath;
            merged.AdditionalEbookPaths = allEbookPaths.Where(path => !string.Equals(path, primaryEbookPath, StringComparison.OrdinalIgnoreCase)).ToList();

            var history = await ReadAsync<ReadOccurrence>("read-history.json");
            var groupIds = group.Select(book => book.Id).ToHashSet(StringComparer.Ordinal);
            var groupHistory = history.Where(item => groupIds.Contains(item.BookId)).ToList();
            var years = group.SelectMany(book => (book.ReadYears ?? []).Append(book.ReadYear ?? 0))
                .Concat(groupHistory.Select(item => item.Year))
                .Where(year => year > 0).Distinct().Order().ToList();
            foreach (var year in years.Where(year => groupHistory.All(item => item.Year != year)))
                groupHistory.Add(new ReadOccurrence(keep.Id, year));
            groupHistory = groupHistory
                .GroupBy(item => (item.Year, item.Month))
                .Select(grouped => new ReadOccurrence(keep.Id, grouped.Key.Year, grouped.Key.Month))
                .OrderBy(item => item.Year).ThenBy(item => item.Month ?? 0).ToList();
            merged.Read = group.Any(book => book.Read) || years.Count > 0;
            merged.ReadYears = years;
            merged.ReadYear = years.Count > 0 ? years[^1] : null;
            merged.ReadHistory = groupHistory.Select(item => new ReadHistoryEntry(item.Year, item.Month)).ToList();
            merged.ReadMonth = groupHistory.LastOrDefault(item => item.Year == merged.ReadYear)?.Month;
            merged.IsCurrentlyReading = !merged.Read && group.Any(book => book.IsCurrentlyReading);
            if (!merged.IsCurrentlyReading) merged.CurrentPage = null;
            else if (merged.CurrentPage is null)
                merged.CurrentPage = group.FirstOrDefault(book => book.IsCurrentlyReading && book.CurrentPage.HasValue)?.CurrentPage;
            var tiers = group.Where(book => book.QueueTier.HasValue).Select(book => book.QueueTier!.Value).ToList();
            merged.QueueTier = tiers.Count > 0 ? tiers.Min() : null;

            var currentlyReadingElsewhere = books.Count(book => !removeIds.Contains(book.Id) && book.Id != keep.Id && book.IsCurrentlyReading && !book.Read);
            if (merged.IsCurrentlyReading && currentlyReadingElsewhere >= MaxCurrentlyReading) return false;

            books.RemoveAll(book => removeIds.Contains(book.Id));
            books[books.FindIndex(book => book.Id == keep.Id)] = merged;
            await WriteAsync("books.json", books);

            history.RemoveAll(item => removeIds.Contains(item.BookId) || item.BookId == keep.Id);
            history.AddRange(groupHistory);
            await WriteAsync("read-history.json", history);

            var queue = await ReadAsync<string>("reading-queue.json");
            var queueIds = new HashSet<string>(StringComparer.Ordinal);
            var updatedQueue = queue.Select(id => removeIds.Contains(id) ? keep.Id : id).Where(queueIds.Add).ToList();
            await WriteAsync("reading-queue.json", updatedQueue);

            var collections = await ReadAsync<BookCollection>("book-collections.json");
            foreach (var collection in collections)
            {
                collection.BookIds = (collection.BookIds ?? []).Select(id => removeIds.Contains(id) ? keep.Id : id)
                    .Distinct(StringComparer.Ordinal).ToList();
            }
            await WriteAsync("book-collections.json", collections);

            var unmatched = await ReadAsync<string>("openlibrary-unmatched.json");
            if (unmatched.RemoveAll(id => removeIds.Contains(id)) > 0 && !unmatched.Contains(keep.Id, StringComparer.Ordinal)) unmatched.Add(keep.Id);
            await WriteAsync("openlibrary-unmatched.json", unmatched);

            var feedback = await ReadAsync<SuggestionFeedback>("suggestion-feedback.json");
            var mergedFeedback = feedback.Where(item => removeIds.Contains(item.BookId) || item.BookId == keep.Id).OrderByDescending(item => item.UpdatedAt).FirstOrDefault();
            feedback.RemoveAll(item => removeIds.Contains(item.BookId) || item.BookId == keep.Id);
            if (mergedFeedback is not null)
                feedback.Add(mergedFeedback with { BookId = keep.Id, Title = merged.Title, Authors = merged.Authors, Genre = merged.Genre, Series = merged.Series });
            await WriteAsync("suggestion-feedback.json", feedback);
            return true;
        }
        finally { _gate.Release(); }
    }

    public async Task<List<RecommendedBook>> GetRecommendedBooksAsync()
    {
        await _gate.WaitAsync();
        try { return await ReadAsync<RecommendedBook>("recommended-books.json"); }
        finally { _gate.Release(); }
    }

    public async Task SaveRecommendedBooksAsync(List<RecommendedBook> recommendations)
    {
        await _gate.WaitAsync();
        try { await WriteAsync("recommended-books.json", recommendations); }
        finally { _gate.Release(); }
    }

    public async Task<List<SuggestionFeedback>> GetSuggestionFeedbackAsync()
    {
        await _gate.WaitAsync();
        try { return await ReadAsync<SuggestionFeedback>("suggestion-feedback.json"); }
        finally { _gate.Release(); }
    }

    public async Task<bool> SaveSuggestionFeedbackAsync(string bookId, int preference)
    {
        await _gate.WaitAsync();
        try
        {
            var feedback = await ReadAsync<SuggestionFeedback>("suggestion-feedback.json");
            var index = feedback.FindIndex(item => item.BookId == bookId);
            if (preference == 0)
            {
                if (index >= 0) feedback.RemoveAt(index);
                await WriteAsync("suggestion-feedback.json", feedback);
                return true;
            }

            var books = await ReadAsync<Book>("books.json");
            var book = books.FirstOrDefault(item => item.Id == bookId && !item.PendingApproval && !item.NotInteresting);
            if (book is null) return false;
            var entry = new SuggestionFeedback(book.Id, preference, book.Title, book.Authors ?? [], book.Genre ?? "", book.Series ?? "", DateTime.UtcNow);
            if (index >= 0) feedback[index] = entry; else feedback.Add(entry);
            await WriteAsync("suggestion-feedback.json", feedback);
            return true;
        }
        finally { _gate.Release(); }
    }

    public async Task<SeriesBookScanState> GetSeriesBookScanStateAsync()
    {
        await _gate.WaitAsync();
        try
        {
            var states = await ReadAsync<SeriesBookScanState>("series-books-scan.json");
            return states.FirstOrDefault() ?? new SeriesBookScanState();
        }
        finally { _gate.Release(); }
    }

    public async Task SaveSeriesBookScanStateAsync(SeriesBookScanState state)
    {
        await _gate.WaitAsync();
        try { await WriteAsync("series-books-scan.json", [state]); }
        finally { _gate.Release(); }
    }

    public async Task<List<ReadingGoal>> GetReadingGoalsAsync()
    {
        await _gate.WaitAsync();
        try { return await ReadAsync<ReadingGoal>("reading-goals.json"); }
        finally { _gate.Release(); }
    }

    public async Task SaveReadingGoalAsync(ReadingGoal goal)
    {
        await _gate.WaitAsync();
        try
        {
            var goals = await ReadAsync<ReadingGoal>("reading-goals.json");
            var index = goals.FindIndex(item => item.Year == goal.Year);
            if (index < 0) goals.Add(goal); else goals[index] = goal;
            await WriteAsync("reading-goals.json", goals);
        }
        finally { _gate.Release(); }
    }

    public async Task<bool> DeleteReadingGoalAsync(int year)
    {
        await _gate.WaitAsync();
        try
        {
            var goals = await ReadAsync<ReadingGoal>("reading-goals.json");
            if (goals.RemoveAll(item => item.Year == year) == 0) return false;
            await WriteAsync("reading-goals.json", goals);
            return true;
        }
        finally { _gate.Release(); }
    }

    public async Task<bool> AddWishlistBookAsync(Book book)
    {
        await _gate.WaitAsync();
        try
        {
            var wishlist = await ReadAsync<Book>("wishlist-books.json");
            if (wishlist.Any(item => BookKey(item) == BookKey(book))) return false;
            book.Id = Guid.NewGuid().ToString("N");
            wishlist.Add(book);
            await WriteAsync("wishlist-books.json", wishlist);
            var suggestions = await ReadAsync<RecommendedBook>("recommended-books.json");
            if (suggestions.RemoveAll(item => BookKey(item.Book) == BookKey(book)) > 0)
                await WriteAsync("recommended-books.json", suggestions);
            return true;
        }
        finally { _gate.Release(); }
    }

    public async Task<bool> DeleteWishlistBookAsync(string id)
    {
        await _gate.WaitAsync();
        try
        {
            var wishlist = await ReadAsync<Book>("wishlist-books.json");
            if (wishlist.RemoveAll(book => book.Id == id) == 0) return false;
            await WriteAsync("wishlist-books.json", wishlist);
            return true;
        }
        finally { _gate.Release(); }
    }

    public async Task<bool> DeleteRecommendedBookAsync(string id)
    {
        await _gate.WaitAsync();
        try
        {
            var recommendations = await ReadAsync<RecommendedBook>("recommended-books.json");
            if (recommendations.RemoveAll(item => item.Book.Id == id) == 0) return false;
            await WriteAsync("recommended-books.json", recommendations);
            var states = await ReadAsync<SeriesBookScanState>("series-books-scan.json");
            if (states.Count > 0) { states[0].Found = recommendations.Count; await WriteAsync("series-books-scan.json", states); }
            return true;
        }
        finally { _gate.Release(); }
    }

    public async Task<bool> UpdateWishlistBookAsync(string id, Book book)
    {
        await _gate.WaitAsync();
        try
        {
            var wishlist = await ReadAsync<Book>("wishlist-books.json");
            var index = wishlist.FindIndex(item => item.Id == id);
            if (index < 0) return false;
            book.Id = id;
            wishlist[index] = book;
            await WriteAsync("wishlist-books.json", wishlist);
            return true;
        }
        finally { _gate.Release(); }
    }

    public async Task<List<Book>> GetWishlistBooksAsync()
    {
        await _gate.WaitAsync();
        try { return await ReadAsync<Book>("wishlist-books.json"); }
        finally { _gate.Release(); }
    }

    public async Task<bool> TransferWishlistBookAsync(string id)
    {
        await _gate.WaitAsync();
        try
        {
            var wishlist = await ReadAsync<Book>("wishlist-books.json");
            var book = wishlist.FirstOrDefault(item => item.Id == id);
            if (book is null) return false;
            wishlist.Remove(book);
            var books = await ReadAsync<Book>("books.json");
            book.Id = Guid.NewGuid().ToString("N");
            book.Read = false; book.ReadYear = null; book.ReadYears = []; book.IsCurrentlyReading = false;
            books.Add(book);
            await WriteAsync("books.json", books);
            await WriteAsync("wishlist-books.json", wishlist);
            return true;
        }
        finally { _gate.Release(); }
    }

    public async Task SaveWishlistAsync(Wishlist wishlist)
    {
        await _gate.WaitAsync();
        try
        {
            var items = await ReadAsync<Wishlist>("wishlists.json");
            items.Add(wishlist);
            await WriteAsync("wishlists.json", items);
        }
        finally { _gate.Release(); }
    }

    public async Task<bool> DeleteWishlistAsync(string id)
    {
        await _gate.WaitAsync();
        try
        {
            var items = await ReadAsync<Wishlist>("wishlists.json");
            var removed = items.RemoveAll(item => item.Id == id);
            if (removed == 0) return false;
            await WriteAsync("wishlists.json", items);
            return true;
        }
        finally { _gate.Release(); }
    }

    public async Task<bool> DeleteWishlistListAsync(string title)
    {
        await _gate.WaitAsync();
        try
        {
            var items = await ReadAsync<Wishlist>("wishlists.json");
            var removed = items.RemoveAll(item => string.Equals(item.Title, title, StringComparison.Ordinal));
            if (removed == 0) return false;
            await WriteAsync("wishlists.json", items);
            return true;
        }
        finally { _gate.Release(); }
    }

    public async Task<(List<Book> Imported, int Skipped, int Merged)> ImportEpubsAsync(
        IReadOnlyList<(Book Book, IFormFile File, string FileName)> candidates)
    {
        await _gate.WaitAsync();
        var savedPaths = new List<string>();
        try
        {
            var books = await ReadAsync<Book>("books.json");
            NormalizeBooks(books);
            var imported = new List<Book>();
            var skipped = 0;
            var merged = 0;
            foreach (var candidate in candidates)
            {
                var book = candidate.Book;
                NormalizeBook(book);
                var existing = FindEpubMatch(books, book);
                if (existing is not null)
                {
                    var alreadyHasEpub = new[] { existing.EbookPath }
                        .Concat(existing.AdditionalEbookPaths ?? [])
                        .Where(path => !string.IsNullOrWhiteSpace(path))
                        .Select(path => ResolveEbookPath(path!))
                        .Any(File.Exists);
                    if (alreadyHasEpub)
                    {
                        skipped++;
                        continue;
                    }

                    var (name, savedPath) = await SaveEpubFileAsync(candidate.File, candidate.FileName);
                    savedPaths.Add(savedPath);
                    existing.EbookPath = name;
                    existing.EbookFileName = name;
                    var hadPhysical = existing.Format is BookFormat.Physical or BookFormat.Both;
                    existing.Format = hadPhysical ? BookFormat.Both : BookFormat.Ebook;
                    if (string.IsNullOrWhiteSpace(existing.Isbn)) existing.Isbn = book.Isbn;
                    if (string.IsNullOrWhiteSpace(existing.Description)) existing.Description = book.Description;
                    if (string.IsNullOrWhiteSpace(existing.Publisher)) existing.Publisher = book.Publisher;
                    existing.PageCount ??= book.PageCount;
                    merged++;
                    continue;
                }

                var (storedName, path) = await SaveEpubFileAsync(candidate.File, candidate.FileName);
                savedPaths.Add(path);
                book.EbookPath = storedName;
                book.EbookFileName = storedName;
                book.Id = Guid.NewGuid().ToString("N");
                book.PendingApproval = true;
                books.Add(book);
                imported.Add(book);
            }

            if (imported.Count > 0 || merged > 0)
                await WriteAsync("books.json", books);
            return (imported, skipped, merged);
        }
        catch
        {
            foreach (var path in savedPaths)
                if (File.Exists(path)) File.Delete(path);
            throw;
        }
        finally { _gate.Release(); }
    }

    private async Task<(string StoredName, string Path)> SaveEpubFileAsync(IFormFile file, string fileName)
    {
        var directory = Path.Combine(_dataDirectory, "ebooks");
        Directory.CreateDirectory(directory);
        var safeName = Path.GetFileName(fileName);
        foreach (var invalidCharacter in Path.GetInvalidFileNameChars())
            safeName = safeName.Replace(invalidCharacter, '_');
        safeName = string.IsNullOrWhiteSpace(safeName) ? "book.epub" : safeName;
        var extension = Path.GetExtension(safeName);
        var stem = Path.GetFileNameWithoutExtension(safeName);
        for (var suffix = 0; ; suffix++)
        {
            var storedName = suffix == 0 ? safeName : $"{stem} ({suffix}){extension}";
            var path = Path.Combine(directory, storedName);
            FileStream output;
            try
            {
                output = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            }
            catch (IOException) when (File.Exists(path))
            {
                continue;
            }

            try
            {
                await using (output)
                    await file.CopyToAsync(output);
                return (storedName, path);
            }
            catch
            {
                File.Delete(path);
                throw;
            }
        }
    }

    private static Book? FindEpubMatch(IEnumerable<Book> books, Book candidate)
    {
        var list = books as IList<Book> ?? books.ToList();
        var isbn = IsbnDigits(candidate.Isbn);
        if (isbn.Length > 0)
        {
            var byIsbn = list.FirstOrDefault(book => IsbnDigits(book.Isbn) == isbn);
            if (byIsbn is not null) return byIsbn;
        }
        var exact = list.FirstOrDefault(book => BookKey(book) == BookKey(candidate));
        if (exact is not null) return exact;

        var title = LooseTitle(candidate.Title);
        if (title.Length == 0) return null;
        var authors = LooseAuthors(candidate.Authors);
        return list.FirstOrDefault(book =>
        {
            if (LooseTitle(book.Title) != title) return false;
            var other = LooseAuthors(book.Authors);
            return authors.Count == 0 || other.Count == 0 || authors.Overlaps(other);
        });
    }

    private static string LooseTitle(string? value)
    {
        var text = System.Text.RegularExpressions.Regex.Replace(value ?? "", @"\([^)]*\)|\[[^\]]*\]", " ");
        var colon = text.IndexOf(':');
        if (colon > 0) text = text[..colon];
        var decomposed = text.Normalize(NormalizationForm.FormD)
            .Where(c => System.Globalization.CharUnicodeInfo.GetUnicodeCategory(c) != System.Globalization.UnicodeCategory.NonSpacingMark);
        var letters = new string(decomposed.Select(c => char.IsLetterOrDigit(c) ? char.ToLowerInvariant(c) : ' ').ToArray());
        var words = letters.Split(' ', StringSplitOptions.RemoveEmptyEntries)
            .Where((word, index) => index > 0 || word is not ("the" or "a" or "an" or "en" or "et" or "ei"));
        return string.Join(' ', words);
    }

    private static HashSet<string> LooseAuthors(IEnumerable<string>? authors)
    {
        var result = new HashSet<string>(StringComparer.Ordinal);
        foreach (var author in authors ?? [])
        {
            var name = author.Contains(',') ? string.Join(' ', author.Split(',').Reverse()) : author;
            var decomposed = name.Normalize(NormalizationForm.FormD)
                .Where(c => System.Globalization.CharUnicodeInfo.GetUnicodeCategory(c) != System.Globalization.UnicodeCategory.NonSpacingMark);
            var tokens = new string(decomposed.Select(c => char.IsLetter(c) ? char.ToLowerInvariant(c) : ' ').ToArray())
                .Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (tokens.Length > 0) result.Add(tokens[^1]);
        }
        return result;
    }

    private static Book? FindDuplicate(IEnumerable<Book> books, Book candidate)
    {
        var key = BookKey(candidate);
        var isbn = IsbnDigits(candidate.Isbn);
        return books.FirstOrDefault(book => string.Equals(BookKey(book), key, StringComparison.Ordinal)
            || (isbn.Length > 0 && IsbnDigits(book.Isbn) == isbn));
    }

    public static bool IsDuplicateBook(Book existing, Book candidate)
    {
        return TitleComparisonKeys(existing).Overlaps(TitleComparisonKeys(candidate));
    }

    private static HashSet<string> TitleComparisonKeys(Book book)
    {
        static string Normalize(string? value)
        {
            var title = System.Text.RegularExpressions.Regex.Replace(value ?? "", @"\([^)]*\)|\[[^\]]*\]", " ");
            var decomposed = title.Normalize(NormalizationForm.FormD)
                .Where(c => System.Globalization.CharUnicodeInfo.GetUnicodeCategory(c) != System.Globalization.UnicodeCategory.NonSpacingMark);
            var words = new string(decomposed.Select(c => char.IsLetterOrDigit(c) ? char.ToLowerInvariant(c) : ' ').ToArray())
                .Split(' ', StringSplitOptions.RemoveEmptyEntries).ToList();
            if (words.Count > 1 && words[0] is "the" or "a" or "an" or "en" or "et" or "ei" or "den" or "det" or "de")
                words.RemoveAt(0);
            return string.Join(' ', words);
        }

        var rawTitle = book.Title ?? "";
        var original = Normalize(rawTitle);
        var keys = new HashSet<string>(StringComparer.Ordinal);
        if (original.Length > 0) keys.Add(original);
        var colon = rawTitle.IndexOf(':');
        if (colon > 0)
        {
            var beforeSubtitle = Normalize(rawTitle[..colon]);
            if (beforeSubtitle.Length > 0) keys.Add(beforeSubtitle);
        }
        var series = Normalize(book.Series);
        if (series.Length >= 3 && original.Length > 0)
        {
            var withoutSeries = System.Text.RegularExpressions.Regex.Replace(Normalize(rawTitle),
                $@"(?<![\p{{L}}\p{{N}}]){System.Text.RegularExpressions.Regex.Escape(series)}(?![\p{{L}}\p{{N}}])", " ");
            withoutSeries = System.Text.RegularExpressions.Regex.Replace(withoutSeries, @"^(?:\d+\s+)+|(?:\s+\d+)+$", " ");
            withoutSeries = Normalize(withoutSeries);
            if (withoutSeries.Length > 0) keys.Add(withoutSeries);
        }
        return keys;
    }

    private static string IsbnDigits(string? isbn) =>
        new string((isbn ?? "").Where(character => char.IsDigit(character) || character is 'x' or 'X').ToArray()).ToUpperInvariant();

    private static void MergeDuplicate(Book existing, Book imported)
    {
        MergeApprovedBook(existing, imported);
        if (string.IsNullOrWhiteSpace(existing.Isbn)) existing.Isbn = imported.Isbn;
        if (string.IsNullOrWhiteSpace(existing.CoverUrl)) existing.CoverUrl = imported.CoverUrl;
        if (string.IsNullOrWhiteSpace(existing.Description)) existing.Description = imported.Description;
        if (string.IsNullOrWhiteSpace(existing.Publisher)) existing.Publisher = imported.Publisher;
        existing.PageCount ??= imported.PageCount;
    }

    private static string BookKey(Book book) =>
        $"{NormalizeBookValue(book.Title)}\u001e{AuthorKey(book.Authors)}";

    private static void MergeApprovedBook(Book existing, Book imported)
    {
        var hasEbook = existing.Format is BookFormat.Ebook or BookFormat.Both
            || imported.Format is BookFormat.Ebook or BookFormat.Both;
        var hasPhysical = existing.Format is BookFormat.Physical or BookFormat.Both
            || imported.Format is BookFormat.Physical or BookFormat.Both;
        existing.Format = hasEbook && hasPhysical
            ? BookFormat.Both
            : hasPhysical ? BookFormat.Physical : BookFormat.Ebook;
        existing.Genre = GenreNormalizer.Normalize($"{existing.Genre}, {imported.Genre}");

        if (string.IsNullOrWhiteSpace(existing.Series) && !string.IsNullOrWhiteSpace(imported.Series))
        {
            existing.Series = imported.Series;
            existing.NoSeries = false;
        }

        if (string.IsNullOrWhiteSpace(existing.EbookPath))
            existing.EbookPath = imported.EbookPath;
        if (string.IsNullOrWhiteSpace(existing.EbookFileName))
            existing.EbookFileName = imported.EbookFileName;
        if (string.IsNullOrWhiteSpace(existing.AmazonAsin))
            existing.AmazonAsin = imported.AmazonAsin;
        existing.IsKindle |= imported.IsKindle;
    }

    private static bool NormalizeBooks(IEnumerable<Book> books)
    {
        var updated = false;
        foreach (var book in books)
            updated |= NormalizeBook(book);
        return updated;
    }

    private static bool NormalizeBook(Book book)
    {
        var updated = NormalizeSeriesGenre(book);
        var genre = GenreNormalizer.Normalize(book.Genre);
        if (!string.Equals(book.Genre, genre, StringComparison.Ordinal))
        {
            book.Genre = genre;
            updated = true;
        }
        return updated;
    }

    private static bool NormalizeSeriesGenre(Book book)
    {
        var genres = new List<string>();
        var updated = false;
        foreach (var genre in (book.Genre ?? "").Split(','))
        {
            var separator = genre.IndexOf(':');
            if (separator < 0)
            {
                genres.Add(genre.Trim());
                continue;
            }

            var tag = genre[..separator].Trim();
            if (!tag.Equals("franchise", StringComparison.OrdinalIgnoreCase)
                && !tag.Equals("series", StringComparison.OrdinalIgnoreCase)
                && !tag.Equals("serie", StringComparison.OrdinalIgnoreCase))
            {
                genres.Add(genre.Trim());
                continue;
            }

            var series = genre[(separator + 1)..].Trim().Replace('_', ' ');
            if (string.IsNullOrWhiteSpace(book.Series) && series.Length > 0)
            {
                book.Series = series;
                book.NoSeries = false;
            }
            updated = true;
        }
        if (updated)
            book.Genre = string.Join(", ", genres.Where(genre => genre.Length > 0));
        return updated;
    }

    private static string AuthorKey(IEnumerable<string>? authors) =>
        string.Join("\u001f", (authors ?? [])
            .Select(NormalizeBookValue)
            .Where(author => author.Length > 0)
            .Distinct(StringComparer.Ordinal)
            .Order(StringComparer.Ordinal));

    private static string NormalizeBookValue(string? value) =>
        string.Join(' ', (value ?? "").Normalize(NormalizationForm.FormKC)
            .Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))
            .ToUpperInvariant();

    public string ResolveEbookPath(string storedName)
    {
        var path = Path.GetFullPath(Path.Combine(_dataDirectory, "ebooks", Path.GetFileName(storedName)));
        var root = Path.GetFullPath(Path.Combine(_dataDirectory, "ebooks")) + Path.DirectorySeparatorChar;
        if (!path.StartsWith(root, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Ugyldig filbane.");
        return path;
    }

    private static readonly string[] BackupFiles = ["books.json", "openlibrary-unmatched.json", "reading-queue.json", "wishlists.json", "read-history.json", "wishlist-books.json", "recommended-books.json", "suggestion-feedback.json", "book-collections.json", "series-books-scan.json", "reading-goals.json"];

    public async Task<byte[]> CreateBackupAsync()
    {
        await _gate.WaitAsync();
        try
        {
            using var buffer = new MemoryStream();
            using (var archive = new System.IO.Compression.ZipArchive(buffer, System.IO.Compression.ZipArchiveMode.Create, true))
            {
                foreach (var name in BackupFiles)
                {
                    var path = Path.Combine(_dataDirectory, name);
                    if (!File.Exists(path)) continue;
                    var entry = archive.CreateEntry(name, System.IO.Compression.CompressionLevel.Optimal);
                    await using var entryStream = entry.Open();
                    await using var input = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                    await input.CopyToAsync(entryStream);
                }
            }
            return buffer.ToArray();
        }
        finally { _gate.Release(); }
    }

    // Validerer alle filer først, så ingenting skrives hvis noe er ugyldig.
    public async Task<List<string>> RestoreBackupAsync(IReadOnlyDictionary<string, byte[]> files)
    {
        var accepted = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase);
        foreach (var (rawName, content) in files)
        {
            var name = Path.GetFileName(rawName);
            var known = BackupFiles.FirstOrDefault(file => file.Equals(name, StringComparison.OrdinalIgnoreCase));
            if (known is null) continue;
            try
            {
                using var document = JsonDocument.Parse(content);
                if (document.RootElement.ValueKind != JsonValueKind.Array)
                    throw new InvalidDataException($"{known} må inneholde en JSON-liste.");
            }
            catch (JsonException)
            {
                throw new InvalidDataException($"{known} er ikke gyldig JSON.");
            }
            accepted[known] = content;
        }
        if (accepted.Count == 0)
            throw new InvalidDataException("Fant ingen gjenkjente datafiler (" + string.Join(", ", BackupFiles) + ").");

        await _gate.WaitAsync();
        try
        {
            Directory.CreateDirectory(_dataDirectory);
            foreach (var (name, content) in accepted)
            {
                var path = Path.Combine(_dataDirectory, name);
                var temporary = path + ".tmp";
                await File.WriteAllBytesAsync(temporary, content);
                File.Move(temporary, path, true);
            }
            return accepted.Keys.ToList();
        }
        finally { _gate.Release(); }
    }

    private async Task<List<T>> ReadAsync<T>(string name)
    {
        Directory.CreateDirectory(_dataDirectory);
        var path = Path.Combine(_dataDirectory, name);
        if (!File.Exists(path)) return [];
        await using var input = File.OpenRead(path);
        return await JsonSerializer.DeserializeAsync<List<T>>(input, JsonOptions) ?? [];
    }

    private async Task WriteAsync<T>(string name, List<T> values)
    {
        Directory.CreateDirectory(_dataDirectory);
        var path = Path.Combine(_dataDirectory, name);
        var temporary = path + ".tmp";
        await using (var output = File.Create(temporary))
            await JsonSerializer.SerializeAsync(output, values, JsonOptions);
        File.Move(temporary, path, true);
    }
}
