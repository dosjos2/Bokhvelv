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
    public string? EbookFileName { get; set; }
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

public sealed record SendRequest(string Recipient, List<string> BookIds);
public sealed record QueueEntry(string Id, int Tier);
