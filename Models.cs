namespace Bokhvelv;

public enum BookFormat { Ebook, Physical, Both }

public sealed class Book
{
    public string Id { get; set; } = "";
    public string Title { get; set; } = "";
    public List<string> Authors { get; set; } = [];
    public string Isbn { get; set; } = "";
    public string Genre { get; set; } = "";
    public string CoverUrl { get; set; } = "";
    public string Description { get; set; } = "";
    public string Publisher { get; set; } = "";
    public int? PageCount { get; set; }
    public int? EpubPositions { get; set; }
    public string? EpubLocation { get; set; }
    public string? EbookFileName { get; set; }
    public List<string> AdditionalEbookPaths { get; set; } = [];
    public string AmazonAsin { get; set; } = "";
    public bool IsKindle { get; set; }
    public string Series { get; set; } = "";
    public bool NoSeries { get; set; }
    public BookFormat Format { get; set; } = BookFormat.Ebook;
    public bool Read { get; set; }
    public bool IsCurrentlyReading { get; set; }
    public int? CurrentPage { get; set; }
    public bool NotInteresting { get; set; }
    public bool PendingApproval { get; set; }
    public int? QueueTier { get; set; }
    public int? ReadYear { get; set; }
    public int? ReadMonth { get; set; }
    public List<int> ReadYears { get; set; } = [];
    public List<ReadHistoryEntry> ReadHistory { get; set; } = [];
    public double? Rating { get; set; }
    public string? EbookPath { get; set; }
    public double? PopularityRating { get; set; }
    public int? PopularityCount { get; set; }
    public DateTime? PopularityCheckedAt { get; set; }
    public DateTime? SeriesCheckedAt { get; set; }
    public DateTime? SeriesNumberCheckedAt { get; set; }
    public string? LoanedTo { get; set; }
    public DateOnly? LoanedDate { get; set; }
    public DateOnly? LoanDueDate { get; set; }
}

public sealed class Wishlist
{
    public string Id { get; set; } = "";
    public string Title { get; set; } = "";
    public string BookTitle { get; set; } = "";
    public string Author { get; set; } = "";
    public string Note { get; set; } = "";
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
}

public sealed class BookCollection
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string Name { get; set; } = "";
    public List<string> BookIds { get; set; } = [];
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
}

public sealed record SendRequest(string Recipient, List<string> BookIds);
public sealed record QueueEntry(string Id, int Tier);
public sealed record BookCollectionRequest(string Name);
public sealed record BookCollectionBookRequest(string BookId);
public sealed record MergeDuplicateBooksRequest(string KeepBookId, List<string> RemoveBookIds, Book MergedBook);
public sealed record SuggestionFeedbackRequest(string BookId, int Preference);
public sealed record SuggestionFeedback(string BookId, int Preference, string Title, List<string> Authors, string Genre, string Series, DateTime UpdatedAt);
public sealed record ReadOccurrence(string BookId, int Year, int? Month = null);
public sealed record ReadHistoryEntry(int Year, int? Month);
public sealed record RecommendedBook(Book Book, string Series, bool SeriesVerified = false);
public sealed class SeriesBookScanState
{
    public string Status { get; set; } = "idle";
    public int Total { get; set; }
    public int Processed { get; set; }
    public int Found { get; set; }
    public int Failed { get; set; }
    public int DuplicatesSkipped { get; set; }
    public int CollectionsSkipped { get; set; }
    public string CurrentSeries { get; set; } = "";
    public List<string> CompletedSeries { get; set; } = [];
    public List<string> FailedSeries { get; set; } = [];
}
public sealed record ReadingGoal(int Year, int Books, int Pages);
