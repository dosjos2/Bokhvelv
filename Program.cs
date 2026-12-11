using System.IO.Compression;
using System.Net;
using System.Net.Mail;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Security.Cryptography;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Http.Features;
using Bokhvelv;
using ModelContextProtocol.Server;

const long MaxEpubUploadBytes = 250L * 1024 * 1024;
var seriesBookScanGate = new SemaphoreSlim(1, 1);
var builder = WebApplication.CreateBuilder(args);
builder.Services.AddSingleton<LibraryStore>();
builder.Services.AddHttpClient<GoodreadsService>();
builder.Services.AddHttpClient<BookMetadataService>();
builder.Services.AddHttpClient<BookCoverCache>()
    .ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false });
builder.Services.AddMemoryCache();
builder.Services.AddMcpServer()
    .WithHttpTransport(options => options.Stateless = true)
    .WithTools<McpBookTools>();
builder.Services.Configure<FormOptions>(options => options.MultipartBodyLengthLimit = MaxEpubUploadBytes);
builder.Services.ConfigureHttpJsonOptions(options =>
    options.SerializerOptions.Converters.Add(new JsonStringEnumConverter()));

var allowedEmails = builder.Configuration.GetSection("Authentication:AllowedEmails").Get<string[]>()
    ?.Where(email => !string.IsNullOrWhiteSpace(email)).Select(email => email.Trim()).ToArray() ?? [];
bool IsAllowedEmail(string? email) =>
    !string.IsNullOrWhiteSpace(email) && allowedEmails.Contains(email.Trim(), StringComparer.OrdinalIgnoreCase);
var googleLoginClientId = builder.Configuration["Authentication:Google:ClientId"];
var googleLoginClientSecret = builder.Configuration["Authentication:Google:ClientSecret"];
var googleLoginEnabled = !string.IsNullOrWhiteSpace(googleLoginClientId) && !string.IsNullOrWhiteSpace(googleLoginClientSecret);

var authBuilder = builder.Services.AddAuthentication(options =>
{
    options.DefaultScheme = Microsoft.AspNetCore.Authentication.Cookies.CookieAuthenticationDefaults.AuthenticationScheme;
    options.DefaultChallengeScheme = Microsoft.AspNetCore.Authentication.Cookies.CookieAuthenticationDefaults.AuthenticationScheme;
}).AddCookie(options =>
{
    options.Cookie.Name = "bokhvelv.auth";
    options.Cookie.HttpOnly = true;
    options.Cookie.SameSite = SameSiteMode.Lax;
    options.Cookie.SecurePolicy = CookieSecurePolicy.SameAsRequest;
    options.ExpireTimeSpan = TimeSpan.FromDays(30);
    options.SlidingExpiration = true;
    options.Events.OnRedirectToLogin = context => { context.Response.StatusCode = StatusCodes.Status401Unauthorized; return Task.CompletedTask; };
    options.Events.OnRedirectToAccessDenied = context => { context.Response.StatusCode = StatusCodes.Status403Forbidden; return Task.CompletedTask; };
});
if (googleLoginEnabled)
{
    authBuilder.AddGoogle(options =>
    {
        options.ClientId = googleLoginClientId!;
        options.ClientSecret = googleLoginClientSecret!;
        options.Scope.Add("email");
        options.Events.OnTicketReceived = context =>
        {
            var email = context.Principal?.FindFirst(System.Security.Claims.ClaimTypes.Email)?.Value;
            var verified = context.Principal?.FindFirst("email_verified")?.Value;
            if (!IsAllowedEmail(email) || string.Equals(verified, "false", StringComparison.OrdinalIgnoreCase))
            {
                context.HandleResponse();
                context.Response.Redirect("/?login=denied");
            }
            return Task.CompletedTask;
        };
    });
}
builder.Services.AddAuthorization();
builder.Services.Configure<ForwardedHeadersOptions>(options =>
{
    options.ForwardedHeaders = Microsoft.AspNetCore.HttpOverrides.ForwardedHeaders.XForwardedFor
        | Microsoft.AspNetCore.HttpOverrides.ForwardedHeaders.XForwardedProto;
    options.KnownIPNetworks.Clear();
    options.KnownProxies.Clear();
});
var app = builder.Build();

app.UseForwardedHeaders();
app.UseAuthentication();
app.UseAuthorization();

// Skrivebeskyttet uten innlogging: alle endringer under /api krever en godkjent bruker.
app.Use(async (context, next) =>
{
    var path = context.Request.Path;
    var isRead = HttpMethods.IsGet(context.Request.Method) || HttpMethods.IsHead(context.Request.Method)
        || HttpMethods.IsOptions(context.Request.Method);
    if (path.StartsWithSegments("/api") && !isRead
        && !IsAllowedEmail(context.User.FindFirst(System.Security.Claims.ClaimTypes.Email)?.Value))
    {
        context.Response.StatusCode = context.User.Identity?.IsAuthenticated == true
            ? StatusCodes.Status403Forbidden : StatusCodes.Status401Unauthorized;
        context.Response.ContentType = "application/json";
        await context.Response.WriteAsync("{\"error\":\"Du må være innlogget for å gjøre endringer.\"}");
        return;
    }
    await next();
});

app.MapGet("/auth/login", (HttpContext context) =>
    googleLoginEnabled
        ? Results.Challenge(new Microsoft.AspNetCore.Authentication.AuthenticationProperties { RedirectUri = "/" }, ["Google"])
        : Results.Problem("Google-innlogging er ikke konfigurert (Authentication:Google).", statusCode: 503));
app.MapPost("/auth/logout", async (HttpContext context) =>
{
    await context.SignOutAsync();
    return Results.NoContent();
});
app.MapGet("/api/me", (HttpContext context) =>
{
    var email = context.User.FindFirst(System.Security.Claims.ClaimTypes.Email)?.Value;
    var authenticated = IsAllowedEmail(email);
    return Results.Ok(new { authenticated, email = authenticated ? email : null, loginAvailable = googleLoginEnabled });
});
if (app.Environment.IsDevelopment() && allowedEmails.Length > 0)
{
    app.MapGet("/auth/dev-login", async (HttpContext context) =>
    {
        var identity = new System.Security.Claims.ClaimsIdentity(
            [new System.Security.Claims.Claim(System.Security.Claims.ClaimTypes.Email, allowedEmails[0]),
             new System.Security.Claims.Claim(System.Security.Claims.ClaimTypes.Name, allowedEmails[0])],
            Microsoft.AspNetCore.Authentication.Cookies.CookieAuthenticationDefaults.AuthenticationScheme);
        await context.SignInAsync(new System.Security.Claims.ClaimsPrincipal(identity));
        return Results.Redirect("/");
    });
}

if (app.Configuration.GetValue("Mcp:Enabled", true))
{
    var mcpApiKey = app.Configuration["Mcp:ApiKey"];
    app.Use(async (context, next) =>
    {
        if (!context.Request.Path.StartsWithSegments("/mcp"))
        {
            await next();
            return;
        }

        var remoteAddress = context.Connection.RemoteIpAddress;
        if (remoteAddress is null)
        {
            context.Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }
        if (!IPAddress.IsLoopback(remoteAddress))
        {
            var authorization = context.Request.Headers.Authorization.ToString();
            var suppliedKey = authorization.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)
                ? authorization["Bearer ".Length..].Trim()
                : "";
            var expectedBytes = System.Text.Encoding.UTF8.GetBytes(mcpApiKey ?? "");
            var suppliedBytes = System.Text.Encoding.UTF8.GetBytes(suppliedKey);
            if (expectedBytes.Length == 0
                || expectedBytes.Length != suppliedBytes.Length
                || !CryptographicOperations.FixedTimeEquals(expectedBytes, suppliedBytes))
            {
                context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                return;
            }
        }

        await next();
    });
}

app.Use(async (context, next) =>
{
    if (context.Request.Path.Equals("/api/import/files", StringComparison.OrdinalIgnoreCase))
    {
        var requestSizeFeature = context.Features.Get<IHttpMaxRequestBodySizeFeature>();
        if (requestSizeFeature is { IsReadOnly: false })
            requestSizeFeature.MaxRequestBodySize = MaxEpubUploadBytes;
    }
    await next();
});
app.UseDefaultFiles();
app.UseStaticFiles();
var coverDirectory = Path.Combine(DataPaths.Resolve(app.Environment), "covers");
Directory.CreateDirectory(coverDirectory);
app.UseStaticFiles(new StaticFileOptions
{
    FileProvider = new Microsoft.Extensions.FileProviders.PhysicalFileProvider(coverDirectory),
    RequestPath = "/covers",
    OnPrepareResponse = context =>
        context.Context.Response.Headers.CacheControl = "public,max-age=31536000,immutable"
});

app.MapGet("/api/config/public", (IConfiguration configuration) =>
{
    var clientId = configuration["GoogleDrive:ClientId"];
    if (string.IsNullOrWhiteSpace(clientId))
        return Results.Problem(
            "Google Drive krever en OAuth Web Client ID i GoogleDrive:ClientId i appsettings.json.",
            statusCode: 503);
    return Results.Ok(new { googleDriveClientId = clientId });
});

if (app.Configuration.GetValue("Mcp:Enabled", true))
    app.MapMcp("/mcp");

app.MapGet("/api/books", async (LibraryStore store, string? q, string? sort, string? group) =>
{
    var books = await store.GetBooksAsync();
    if (!string.IsNullOrWhiteSpace(q))
    {
        var needle = q.Trim();
        books = books.Where(book => book.Title.Contains(needle, StringComparison.OrdinalIgnoreCase)
            || (book.Authors?.Any(author => author.Contains(needle, StringComparison.OrdinalIgnoreCase)) ?? false)
            || (book.Genre?.Contains(needle, StringComparison.OrdinalIgnoreCase) ?? false)
            || (book.Series?.Contains(needle, StringComparison.OrdinalIgnoreCase) ?? false)).ToList();
    }

    books = sort?.ToLowerInvariant() switch
    {
        "author" => books.OrderBy(book => book.Authors?.FirstOrDefault() ?? "", StringComparer.CurrentCultureIgnoreCase)
            .ThenBy(book => book.Title, StringComparer.CurrentCultureIgnoreCase).ToList(),
        "genre" => books.OrderBy(book => book.Genre, StringComparer.CurrentCultureIgnoreCase)
            .ThenBy(book => book.Title, StringComparer.CurrentCultureIgnoreCase).ToList(),
        "pages" => books.OrderBy(book => book.PageCount ?? int.MaxValue).ToList(),
        "positions" => books.OrderBy(book => book.EpubPositions ?? int.MaxValue).ToList(),
        _ => books.OrderBy(book => book.Title).ToList()
    };

    return Results.Ok(new { books, group = group ?? "none" });
});

app.MapGet("/api/books/{id}/epub", async (string id, LibraryStore store) =>
{
    var book = (await store.GetBooksAsync()).FirstOrDefault(item => item.Id == id);
    if (book is null) return Results.NotFound();
    var ebookPaths = new[] { book.EbookPath }.Concat(book.AdditionalEbookPaths ?? []);
    var path = ebookPaths.Where(name => !string.IsNullOrWhiteSpace(name))
        .Select(name => store.ResolveEbookPath(name!))
        .FirstOrDefault(File.Exists);
    return path is null
        ? Results.NotFound(new { error = "Fant ingen tilgjengelig EPUB-fil for denne boken." })
        : Results.File(path, "application/epub+zip", enableRangeProcessing: true);
});

app.MapGet("/api/reading-queue", async (LibraryStore store) =>
    Results.Ok(await store.GetReadingQueueAsync()));

app.MapPut("/api/reading-queue", async (List<QueueEntry> entries, LibraryStore store) =>
{
    await store.SaveReadingQueueAsync(entries.Select(entry => (entry.Id, entry.Tier)));
    return Results.Ok(await store.GetReadingQueueAsync());
});

app.MapPost("/api/reading-queue/auto-sort", async (LibraryStore store) =>
{
    var queue = await store.GetReadingQueueAsync();
    var library = await store.GetLibraryBooksAsync();
    var sorted = ReadingQueueSorter.Sort(queue, library);
    await store.SaveReadingQueueAsync(sorted.Select((id, index) => (id, LibraryStore.DefaultQueueTier(index))));
    return Results.Ok(await store.GetReadingQueueAsync());
});

app.MapPost("/api/books", async (Book book, bool? allowDuplicate, LibraryStore store, BookCoverCache covers, ILogger<Book> logger) =>
{
    if (string.IsNullOrWhiteSpace(book.Title))
        return Results.BadRequest(new { error = "Tittel må fylles ut." });
    if (book.Rating is double rating && (rating < 0 || rating > 5 || Math.Abs(rating * 4 - Math.Round(rating * 4)) > 1e-8))
        return Results.BadRequest(new { error = "Rating må være mellom 0 og 5 i trinn på 0,25." });
    if (book.ReadMonth is < 1 or > 12)
        return Results.BadRequest(new { error = "Lesemåned må være mellom 1 og 12." });
    book.Id = string.IsNullOrWhiteSpace(book.Id) ? Guid.NewGuid().ToString("N") : book.Id;
    if (allowDuplicate != true && await store.FindDuplicateAsync(book, book.Id) is { } existing)
        return Results.Conflict(new { message = $"«{existing.Title}» finnes allerede i biblioteket.", existing });
    string? coverWarning = null;
    try
    {
        book.CoverUrl = await covers.CacheAsync(book.CoverUrl) ?? book.CoverUrl;
    }
    catch (HttpRequestException exception)
    {
        logger.LogWarning(exception, "Kunne ikke cache coverbildet for {BookTitle}.", book.Title);
        coverWarning = "Coverbildet kunne ikke lagres lokalt akkurat nå.";
    }
    try
    {
        await store.SaveBookAsync(book);
    }
    catch (InvalidOperationException exception)
    {
        return Results.BadRequest(new { error = exception.Message });
    }
    return Results.Ok(new { book, coverWarning });
});

app.MapPost("/api/books/merge-duplicates", async Task<IResult> (MergeDuplicateBooksRequest request, LibraryStore store, BookCoverCache covers) =>
{
    if (string.IsNullOrWhiteSpace(request.KeepBookId) || request.RemoveBookIds is null || request.RemoveBookIds.Count == 0)
        return Results.BadRequest(new { error = "Velg minst én duplikatoppføring som skal slås sammen." });
    try { request.MergedBook.CoverUrl = await covers.CacheAsync(request.MergedBook.CoverUrl) ?? request.MergedBook.CoverUrl; }
    catch (HttpRequestException) { }
    return await store.MergeDuplicateBooksAsync(request)
        ? Results.NoContent()
        : Results.Conflict(new { error = "Duplikatene kunne ikke slås sammen. Oppdater listen og prøv igjen." });
});

app.MapPut("/api/books/{id}", async (string id, Book updated, LibraryStore store, BookCoverCache covers, ILogger<Book> logger) =>
{
    if (string.IsNullOrWhiteSpace(updated.Title))
        return Results.BadRequest(new { error = "Tittel må fylles ut." });
    if (updated.Rating is double rating && (rating < 0 || rating > 5 || Math.Abs(rating * 4 - Math.Round(rating * 4)) > 1e-8))
        return Results.BadRequest(new { error = "Rating må være mellom 0 og 5 i trinn på 0,25." });
    if (updated.ReadMonth is < 1 or > 12)
        return Results.BadRequest(new { error = "Lesemåned må være mellom 1 og 12." });
    updated.Id = id;
    string? coverWarning = null;
    try
    {
        updated.CoverUrl = await covers.CacheAsync(updated.CoverUrl) ?? updated.CoverUrl;
    }
    catch (HttpRequestException exception)
    {
        logger.LogWarning(exception, "Kunne ikke cache coverbildet for {BookTitle}.", updated.Title);
        coverWarning = "Coverbildet kunne ikke lagres lokalt akkurat nå.";
    }
    bool saved;
    try
    {
        saved = await store.SaveBookAsync(updated);
    }
    catch (InvalidOperationException exception)
    {
        return Results.BadRequest(new { error = exception.Message });
    }
    return saved ? Results.Ok(new { book = updated, coverWarning }) : Results.NotFound();
});

app.MapPost("/api/covers/upload", async (HttpRequest request, BookCoverCache covers, CancellationToken cancellationToken) =>
{
    var url = await covers.SaveUploadAsync(request.Body, request.ContentType?.Split(';')[0].Trim(), cancellationToken);
    return url is null
        ? Results.BadRequest(new { error = "Last opp et bilde (JPEG, PNG, WebP, GIF eller AVIF) på maks 8 MB." })
        : Results.Ok(new { url });
});

app.MapPost("/api/books/cache-covers", async (
    string[]? ids,
    LibraryStore store,
    BookCoverCache covers,
    ILogger<BookCoverCache> logger,
    CancellationToken cancellationToken) =>
{
    var books = await store.GetBooksAsync();
    var selectedIds = ids is null ? null : ids.ToHashSet(StringComparer.Ordinal);
    var remoteCovers = books
        .Where(book => (selectedIds is null || selectedIds.Contains(book.Id))
            && Uri.TryCreate(book.CoverUrl, UriKind.Absolute, out _))
        .ToList();
    var cachedByBookId = new System.Collections.Concurrent.ConcurrentDictionary<string, string>(StringComparer.Ordinal);
    var failed = 0;
    await Parallel.ForEachAsync(remoteCovers, new ParallelOptions
    {
        MaxDegreeOfParallelism = 4,
        CancellationToken = cancellationToken
    }, async (book, token) =>
    {
        try
        {
            var localUrl = await covers.CacheAsync(book.CoverUrl, token);
            if (localUrl is not null)
                cachedByBookId[book.Id] = localUrl;
        }
        catch (HttpRequestException exception)
        {
            Interlocked.Increment(ref failed);
            logger.LogWarning(exception, "Kunne ikke cache coverbildet for {BookTitle}.", book.Title);
        }
        catch (IOException exception)
        {
            Interlocked.Increment(ref failed);
            logger.LogError(exception, "Kunne ikke lagre coverbildet lokalt for {BookTitle}.", book.Title);
        }
    });

    var updated = await store.UpdateCoverUrlsAsync(cachedByBookId);
    return Results.Ok(new { scanned = remoteCovers.Count, cached = updated, failed });
});

app.MapGet("/api/books/missing-covers", async (LibraryStore store, BookCoverCache covers) =>
    (await store.GetBooksAsync()).Where(book => !book.PendingApproval && covers.IsMissing(book.CoverUrl)).Select(book => book.Id));

app.MapPost("/api/books/fetch-missing-covers", async (
    List<string> ids,
    LibraryStore store,
    BookMetadataService metadata,
    BookCoverCache covers,
    ILogger<BookCoverCache> logger,
    CancellationToken cancellationToken) =>
{
    if (ids.Count is 0 or > 10)
        return Results.BadRequest(new { error = "Hent covere for mellom 1 og 10 bøker om gangen." });

    var books = await store.GetBooksAsync();
    var targets = ids.Distinct(StringComparer.Ordinal)
        .Select(id => books.FirstOrDefault(book => book.Id == id))
        .Where(book => book is not null && !book.PendingApproval && covers.IsMissing(book.CoverUrl))
        .Cast<Book>()
        .ToList();
    var found = new Dictionary<string, string>(StringComparer.Ordinal);
    foreach (var book in targets)
    {
        cancellationToken.ThrowIfCancellationRequested();
        await foreach (var candidate in metadata.FindCoverCandidatesAsync(book).WithCancellation(cancellationToken))
        {
            try
            {
                var localUrl = await covers.CacheAsync(candidate, cancellationToken);
                if (localUrl is null) continue;
                found[book.Id] = localUrl;
                break;
            }
            catch (Exception exception) when (exception is HttpRequestException or IOException)
            {
                logger.LogDebug(exception, "Cover-kandidat for {BookTitle} kunne ikke hentes.", book.Title);
            }
        }
        await Task.Delay(TimeSpan.FromMilliseconds(500), cancellationToken);
    }

    var updated = found.Count > 0 ? await store.SetMissingCoverUrlsAsync(found, covers.IsMissing) : 0;
    return Results.Ok(new { checkedBooks = targets.Count, updated, notFound = targets.Count - found.Count });
});

app.MapGet("/api/books/missing-popularity", async (LibraryStore store) =>
{
    var retryBefore = DateTime.UtcNow.AddDays(-30);
    return (await store.GetLibraryBooksAsync())
        .Where(book => book.PopularityRating is null && (book.PopularityCheckedAt is null || book.PopularityCheckedAt < retryBefore))
        .Select(book => book.Id);
});

app.MapPost("/api/books/fetch-popularity", async (
    List<string> ids,
    LibraryStore store,
    BookMetadataService metadata,
    ILogger<BookMetadataService> logger,
    CancellationToken cancellationToken) =>
{
    if (ids.Count is 0 or > 10)
        return Results.BadRequest(new { error = "Hent populæritet for mellom 1 og 10 bøker om gangen." });

    var books = await store.GetBooksAsync();
    var targets = ids.Distinct(StringComparer.Ordinal)
        .Select(id => books.FirstOrDefault(book => book.Id == id))
        .Where(book => book is not null && !book.NotInteresting && !book.PendingApproval)
        .Cast<Book>()
        .ToList();
    var found = new Dictionary<string, (double Rating, int Count)>(StringComparer.Ordinal);
    var attempted = new List<string>();
    var failed = 0;
    foreach (var book in targets)
    {
        cancellationToken.ThrowIfCancellationRequested();
        try
        {
            if (await metadata.FindPopularityAsync(book, cancellationToken) is { } popularity)
                found[book.Id] = popularity;
            attempted.Add(book.Id);
        }
        catch (Exception exception) when (exception is HttpRequestException or System.Text.Json.JsonException or TaskCanceledException && !cancellationToken.IsCancellationRequested)
        {
            failed++;
            logger.LogDebug(exception, "Populæritetsoppslag for {BookTitle} feilet.", book.Title);
        }
        await Task.Delay(TimeSpan.FromMilliseconds(500), cancellationToken);
    }

    var updated = await store.SetPopularityAsync(found, attempted);
    return Results.Ok(new { checkedBooks = targets.Count, updated, notFound = attempted.Count - found.Count, failed });
});

app.MapGet("/api/books/missing-series", async (LibraryStore store) =>
{
    var retryBefore = DateTime.UtcNow.AddDays(-60);
    return (await store.GetLibraryBooksAsync())
        .Where(book => string.IsNullOrWhiteSpace(book.Series) && !book.NoSeries && (book.SeriesCheckedAt is null || book.SeriesCheckedAt < retryBefore))
        .Select(book => book.Id);
});

app.MapPost("/api/books/fetch-series", async (
    List<string> ids,
    LibraryStore store,
    BookMetadataService metadata,
    ILogger<BookMetadataService> logger,
    CancellationToken cancellationToken) =>
{
    if (ids.Count is 0 or > 10)
        return Results.BadRequest(new { error = "Hent serier for mellom 1 og 10 bøker om gangen." });

    var books = await store.GetBooksAsync();
    var targets = ids.Distinct(StringComparer.Ordinal)
        .Select(id => books.FirstOrDefault(book => book.Id == id))
        .Where(book => book is not null && !book.NotInteresting && !book.PendingApproval && !book.NoSeries && string.IsNullOrWhiteSpace(book.Series))
        .Cast<Book>()
        .ToList();
    var found = new Dictionary<string, string>(StringComparer.Ordinal);
    var attempted = new List<string>();
    var failed = 0;
    foreach (var book in targets)
    {
        cancellationToken.ThrowIfCancellationRequested();
        try
        {
            if (await metadata.FindSeriesAsync(book, cancellationToken) is { Length: > 0 } series)
                found[book.Id] = series;
            attempted.Add(book.Id);
        }
        catch (Exception exception) when (exception is HttpRequestException or JsonException or TaskCanceledException && !cancellationToken.IsCancellationRequested)
        {
            failed++;
            logger.LogDebug(exception, "Serieoppslag for {BookTitle} feilet.", book.Title);
        }
        await Task.Delay(TimeSpan.FromMilliseconds(700), cancellationToken);
    }

    var updated = await store.SetSeriesAsync(found, attempted);
    return Results.Ok(new { checkedBooks = targets.Count, updated, notFound = attempted.Count - found.Count, failed });
});

app.MapPost("/api/books/fetch-series-numbers", async (
    List<string> ids,
    LibraryStore store,
    BookMetadataService metadata,
    ILogger<BookMetadataService> logger,
    CancellationToken cancellationToken) =>
{
    if (ids.Count is 0 or > 10)
        return Results.BadRequest(new { error = "Hent bindnummer for mellom 1 og 10 bøker om gangen." });

    var books = await store.GetBooksAsync();
    var targets = ids.Distinct(StringComparer.Ordinal)
        .Select(id => books.FirstOrDefault(book => book.Id == id))
        .Where(book => book is not null && !book.NotInteresting && !book.PendingApproval && !book.NoSeries && !string.IsNullOrWhiteSpace(book.Series))
        .Cast<Book>()
        .ToList();
    var found = new Dictionary<string, int>(StringComparer.Ordinal);
    var attempted = new List<string>();
    var failed = 0;
    foreach (var book in targets)
    {
        cancellationToken.ThrowIfCancellationRequested();
        try
        {
            if (await metadata.FindSeriesNumberAsync(book, cancellationToken) is { } number)
                found[book.Id] = number;
            attempted.Add(book.Id);
        }
        catch (Exception exception) when (exception is HttpRequestException or JsonException or TaskCanceledException && !cancellationToken.IsCancellationRequested)
        {
            failed++;
            logger.LogDebug(exception, "Bindnummer-oppslag for {BookTitle} feilet.", book.Title);
        }
        await Task.Delay(TimeSpan.FromMilliseconds(700), cancellationToken);
    }

    var updated = await store.SetSeriesNumbersAsync(found, attempted);
    return Results.Ok(new { checkedBooks = targets.Count, updated, notFound = attempted.Count - found.Count, failed });
});

app.MapPost("/api/books/sync-openlibrary", async (
    List<string> ids,
    LibraryStore store,
    BookMetadataService metadata,
    CancellationToken cancellationToken) =>
{
    if (ids.Count is 0 or > 10)
        return Results.BadRequest(new { error = "Synkroniser mellom 1 og 10 bøker om gangen." });

    var books = await store.GetBooksAsync();
    var selectedBooks = ids.Distinct(StringComparer.Ordinal)
        .Select(id => books.FirstOrDefault(book => book.Id == id))
        .Where(book => book is not null)
        .Cast<Book>()
        .Where(book => !book.NotInteresting)
        .ToList();
    if (selectedBooks.Count == 0)
    {
        return Results.Ok(new
        {
            checkedBooks = 0,
            matched = 0,
            updated = 0,
            pagesUpdated = 0,
            notFound = 0,
            failed = 0,
            failedBooks = Array.Empty<string>()
        });
    }
    var metadataByBookId = new Dictionary<string, Book>(StringComparer.Ordinal);
    var failedBooks = new List<string>();
    var failedBookIds = new HashSet<string>(StringComparer.Ordinal);
    for (var index = 0; index < selectedBooks.Count; index++)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (index > 0)
            await Task.Delay(TimeSpan.FromMilliseconds(1100), cancellationToken);
        var book = selectedBooks[index];
        try
        {
            var found = await metadata.RefreshWithGoodreadsFallbackAsync(book, cancellationToken);
            if (found is not null)
                metadataByBookId[book.Id] = found;
        }
        catch (Exception exception) when (exception is HttpRequestException or JsonException)
        {
            failedBooks.Add(book.Title);
            failedBookIds.Add(book.Id);
        }
        if (index == selectedBooks.Count - 1)
            await Task.Delay(TimeSpan.FromMilliseconds(1100), cancellationToken);
    }

    var applied = await store.ApplyOpenLibraryMetadataAsync(metadataByBookId);
    var unmatchedIds = selectedBooks
        .Where(book => !metadataByBookId.ContainsKey(book.Id) && !failedBookIds.Contains(book.Id))
        .Select(book => book.Id);
    await store.UpdateOpenLibraryUnmatchedAsync(unmatchedIds, metadataByBookId.Keys);
    return Results.Ok(new
    {
        checkedBooks = selectedBooks.Count,
        matched = metadataByBookId.Count,
        updated = applied.Updated,
        pagesUpdated = applied.PagesUpdated,
        notFound = selectedBooks.Count - metadataByBookId.Count - failedBooks.Count,
        failed = failedBooks.Count,
        failedBooks
    });
});

app.MapGet("/api/books/openlibrary-unmatched", async (LibraryStore store) =>
{
    var unmatchedIds = (await store.GetOpenLibraryUnmatchedIdsAsync()).ToHashSet(StringComparer.Ordinal);
    var unmatchedBooks = (await store.GetBooksAsync()).Where(book => unmatchedIds.Contains(book.Id)
        && !(!string.IsNullOrWhiteSpace(book.Title) && book.Authors.Count > 0
            && !string.IsNullOrWhiteSpace(book.Genre) && !string.IsNullOrWhiteSpace(book.Isbn)
            && !string.IsNullOrWhiteSpace(book.CoverUrl) && book.PageCount is > 0
            && (!string.IsNullOrWhiteSpace(book.Series) || book.NoSeries))).ToList();
    return Results.Ok(unmatchedBooks);
});

app.MapGet("/api/books/pending-approval", async (LibraryStore store) =>
    Results.Ok(await store.GetBooksPendingApprovalAsync()));

app.MapPost("/api/books/{id}/approve", async (string id, LibraryStore store) =>
    await store.SetBookApprovalAsync(id, approve: true) ? Results.NoContent() : Results.NotFound());

app.MapPost("/api/books/{id}/not-interesting", async (string id, LibraryStore store) =>
    await store.SetBookApprovalAsync(id, approve: false, notInteresting: true)
        ? Results.NoContent()
        : Results.NotFound());

app.MapDelete("/api/books/{id}", async (string id, LibraryStore store) =>
    await store.DeleteBookAsync(id) ? Results.NoContent() : Results.NotFound());

app.MapPost("/api/books/{id}/read-again", async (string id, int? year, int? month, LibraryStore store) =>
{
    if (month is < 1 or > 12) return Results.BadRequest(new { error = "Måned må være mellom 1 og 12." });
    return await store.MarkReadAgainAsync(id, year ?? DateTime.Now.Year, month) ? Results.NoContent() : Results.NotFound();
});

app.MapGet("/api/book-collections", async (LibraryStore store) => Results.Ok(await store.GetBookCollectionsAsync()));
app.MapPost("/api/book-collections", async (BookCollectionRequest request, LibraryStore store) =>
{
    var name = request.Name?.Trim() ?? "";
    if (name.Length is < 1 or > 80) return Results.BadRequest(new { error = "Navnet må være mellom 1 og 80 tegn." });
    var collection = await store.CreateBookCollectionAsync(name);
    return collection is null ? Results.Conflict(new { error = "Du har allerede en samling med dette navnet." }) : Results.Ok(collection);
});
app.MapPut("/api/book-collections/{id}", async (string id, BookCollectionRequest request, LibraryStore store) =>
{
    var name = request.Name?.Trim() ?? "";
    if (name.Length is < 1 or > 80) return Results.BadRequest(new { error = "Navnet må være mellom 1 og 80 tegn." });
    return await store.RenameBookCollectionAsync(id, name) ? Results.NoContent() : Results.Conflict(new { error = "Samlingen finnes ikke, eller navnet er allerede i bruk." });
});
app.MapDelete("/api/book-collections/{id}", async (string id, LibraryStore store) =>
    await store.DeleteBookCollectionAsync(id) ? Results.NoContent() : Results.NotFound());
app.MapPost("/api/book-collections/{id}/books", async (string id, BookCollectionBookRequest request, LibraryStore store) =>
    await store.SetBookCollectionMembershipAsync(id, request.BookId, true) ? Results.NoContent() : Results.NotFound());
app.MapDelete("/api/book-collections/{id}/books/{bookId}", async (string id, string bookId, LibraryStore store) =>
    await store.SetBookCollectionMembershipAsync(id, bookId, false) ? Results.NoContent() : Results.NotFound());

app.MapGet("/api/wishlist-books", async (LibraryStore store) => Results.Ok(await store.GetWishlistBooksAsync()));
app.MapPost("/api/wishlist-books", async (Book book, LibraryStore store, BookCoverCache covers) =>
{
    if (string.IsNullOrWhiteSpace(book.Title)) return Results.BadRequest(new { error = "Tittel må fylles ut." });
    book.CoverUrl = await covers.CacheAsync(book.CoverUrl) ?? book.CoverUrl;
    await store.AddWishlistBookAsync(book);
    return Results.Ok(book);
});
app.MapPut("/api/wishlist-books/{id}", async (string id, Book book, LibraryStore store, BookCoverCache covers) =>
{
    if (string.IsNullOrWhiteSpace(book.Title)) return Results.BadRequest(new { error = "Tittel må fylles ut." });
    book.CoverUrl = await covers.CacheAsync(book.CoverUrl) ?? book.CoverUrl;
    return await store.UpdateWishlistBookAsync(id, book) ? Results.NoContent() : Results.NotFound();
});
app.MapPost("/api/wishlist-books/{id}/transfer", async (string id, LibraryStore store) =>
    await store.TransferWishlistBookAsync(id) ? Results.NoContent() : Results.NotFound());
app.MapDelete("/api/wishlist-books/{id}", async (string id, LibraryStore store) =>
    await store.DeleteWishlistBookAsync(id) ? Results.NoContent() : Results.NotFound());
app.MapGet("/api/recommended-books", async (LibraryStore store) =>
{
    var known = await store.GetBooksAsync();
    known.AddRange(await store.GetWishlistBooksAsync());
    var saved = await store.GetRecommendedBooksAsync();
    var clean = new List<RecommendedBook>();
    foreach (var item in saved)
    {
        if (!item.SeriesVerified || !SeriesNameMatches(item.Series, item.Book.Series)
            || IsCollectionOrBoxSet(item.Book.Title) || known.Any(book => LibraryStore.IsDuplicateBook(book, item.Book))) continue;
        known.Add(item.Book);
        clean.Add(item);
    }
    if (clean.Count != saved.Count)
    {
        await store.SaveRecommendedBooksAsync(clean);
        var state = await store.GetSeriesBookScanStateAsync();
        state.Status = "interrupted";
        state.CompletedSeries.Clear();
        state.FailedSeries.Clear();
        state.Total = (await store.GetLibraryBooksAsync()).Where(book => !string.IsNullOrWhiteSpace(book.Series))
            .Select(book => book.Series.Trim()).Distinct(StringComparer.OrdinalIgnoreCase).Count();
        state.Processed = 0; state.Failed = 0; state.Found = clean.Count; state.CurrentSeries = "";
        await store.SaveSeriesBookScanStateAsync(state);
    }
    return Results.Ok(clean);
});
app.MapDelete("/api/recommended-books/{id}", async (string id, LibraryStore store) =>
    await store.DeleteRecommendedBookAsync(id) ? Results.NoContent() : Results.NotFound());
app.MapGet("/api/suggestion-feedback", async (LibraryStore store) =>
    Results.Ok(await store.GetSuggestionFeedbackAsync()));
app.MapPut("/api/suggestion-feedback", async Task<IResult> (SuggestionFeedbackRequest feedback, LibraryStore store) =>
{
    if (string.IsNullOrWhiteSpace(feedback.BookId) || feedback.Preference is not (-1 or 0 or 1))
        return Results.BadRequest(new { error = "Velg en gyldig tilbakemelding på et bokforslag." });
    if (!await store.SaveSuggestionFeedbackAsync(feedback.BookId, feedback.Preference))
        return Results.NotFound(new { error = "Fant ikke boken i biblioteket." });
    return Results.Ok(await store.GetSuggestionFeedbackAsync());
});
app.MapGet("/api/series-books-scan", async (LibraryStore store) => Results.Ok(await store.GetSeriesBookScanStateAsync()));
app.MapGet("/api/reading-goals", async (LibraryStore store) => Results.Ok(await store.GetReadingGoalsAsync()));
app.MapPut("/api/reading-goals/{year:int}", async (int year, ReadingGoal goal, LibraryStore store) =>
{
    if (year < 2000 || year > 2100 || goal.Books is < 1 or > 1000 || goal.Pages is < 0 or > 1_000_000)
        return Results.BadRequest(new { error = "Lesemålet har ugyldige verdier." });
    await store.SaveReadingGoalAsync(goal with { Year = year });
    return Results.NoContent();
});
app.MapDelete("/api/reading-goals/{year:int}", async (int year, LibraryStore store) =>
    await store.DeleteReadingGoalAsync(year) ? Results.NoContent() : Results.NotFound());
app.MapPost("/api/books/fetch-series-books", async (LibraryStore store, BookMetadataService metadata, ILogger<Program> logger, CancellationToken cancellationToken) =>
{
    if (!await seriesBookScanGate.WaitAsync(0))
        return Results.Conflict(new { error = "Søk etter serie bøker pågår allerede. Fremdriften lagres automatisk." });
    try
    {
        var books = await store.GetLibraryBooksAsync();
        var seeds = books.Where(b => !string.IsNullOrWhiteSpace(b.Series)).GroupBy(b => b.Series.Trim(), StringComparer.OrdinalIgnoreCase).Select(g => g.First()).ToList();
        var state = await store.GetSeriesBookScanStateAsync();
        var resumed = state.Status is "running" or "interrupted";
        if (!resumed)
        {
            state = new SeriesBookScanState { Status = "running", Total = seeds.Count };
            await store.SaveRecommendedBooksAsync([]);
        }
        state.Status = "running";
        state.Total = seeds.Count;
        state.FailedSeries.Clear();
        var knownBooks = await store.GetBooksAsync();
        foreach (var wished in await store.GetWishlistBooksAsync())
            knownBooks.Add(wished);
        var recommendations = new List<RecommendedBook>();
        foreach (var suggestion in await store.GetRecommendedBooksAsync())
        {
            if (IsCollectionOrBoxSet(suggestion.Book.Title)) { state.CollectionsSkipped++; continue; }
            if (knownBooks.Any(book => LibraryStore.IsDuplicateBook(book, suggestion.Book))) { state.DuplicatesSkipped++; continue; }
            recommendations.Add(suggestion);
            knownBooks.Add(suggestion.Book);
        }
        await store.SaveRecommendedBooksAsync(recommendations);
        await store.SaveSeriesBookScanStateAsync(state);
        try
        {
            foreach (var seed in seeds.Where(b => !state.CompletedSeries.Contains(b.Series, StringComparer.OrdinalIgnoreCase)))
            {
                cancellationToken.ThrowIfCancellationRequested();
                state.CurrentSeries = seed.Series;
                await store.SaveSeriesBookScanStateAsync(state);
                try
                {
                    var results = await metadata.SearchOpenLibraryOnlyAsync(seed.Series);
                    foreach (var candidate in results.Where(b => !string.IsNullOrWhiteSpace(b.Title)
                        && SeriesNameMatches(b.Series, seed.Series)))
                    {
                        if (IsCollectionOrBoxSet(candidate.Title)) { state.CollectionsSkipped++; continue; }
                        candidate.Series = seed.Series;
                        if (knownBooks.Any(book => LibraryStore.IsDuplicateBook(book, candidate))) { state.DuplicatesSkipped++; continue; }
                        candidate.Id = Guid.NewGuid().ToString("N");
                        recommendations.Add(new RecommendedBook(candidate, seed.Series, SeriesVerified: true));
                        knownBooks.Add(candidate);
                    }
                    state.CompletedSeries.Add(seed.Series);
                }
                catch (Exception exception) when (exception is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
                {
                    logger.LogWarning(exception, "Serieoppslag feilet for {Series}; fortsetter med neste serie.", seed.Series);
                    state.FailedSeries.Add(seed.Series);
                }
                state.Processed = state.CompletedSeries.Count + state.FailedSeries.Count;
                state.Found = recommendations.Count;
                state.Failed = state.FailedSeries.Count;
                await store.SaveRecommendedBooksAsync(recommendations);
                await store.SaveSeriesBookScanStateAsync(state);
                await Task.Delay(TimeSpan.FromMilliseconds(350), cancellationToken);
            }
        }
        catch (OperationCanceledException)
        {
            state.Status = "interrupted";
            state.CurrentSeries = "";
            await store.SaveSeriesBookScanStateAsync(state);
            throw;
        }
        state.Status = state.FailedSeries.Count > 0 ? "interrupted" : "complete";
        state.CurrentSeries = "";
        state.Processed = state.CompletedSeries.Count + state.FailedSeries.Count;
        state.Found = recommendations.Count;
        state.Failed = state.FailedSeries.Count;
        await store.SaveSeriesBookScanStateAsync(state);
        return Results.Ok(new { count = recommendations.Count, state, resumed });
    }
    finally { seriesBookScanGate.Release(); }
});

static bool IsCollectionOrBoxSet(string? title) =>
    System.Text.RegularExpressions.Regex.IsMatch(title ?? "", @"\b(box\s*sets?|boxed\s*sets?|boxsets?|omnibus|antholog(?:y|ies)|collections?|collected\s+(?:works|stories|editions?)|complete\s+(?:series|collections?|works)|bundles?|compilations?|\d+\s*[- ]?book\s+sets?)\b", System.Text.RegularExpressions.RegexOptions.IgnoreCase | System.Text.RegularExpressions.RegexOptions.CultureInvariant);

static bool SeriesNameMatches(string? left, string? right)
{
    static string Normalize(string? value)
    {
        var decomposed = (value ?? "").Normalize(System.Text.NormalizationForm.FormD)
            .Where(character => System.Globalization.CharUnicodeInfo.GetUnicodeCategory(character) != System.Globalization.UnicodeCategory.NonSpacingMark);
        var normalized = string.Join(' ', new string(decomposed.Select(character => char.IsLetterOrDigit(character) ? char.ToLowerInvariant(character) : ' ').ToArray())
            .Split(' ', StringSplitOptions.RemoveEmptyEntries));
        return System.Text.RegularExpressions.Regex.Replace(normalized, @"^(the|a|an|en|et|ei|den|det|de)\s+", "");
    }
    var first = Normalize(left); var second = Normalize(right);
    return first.Length > 0 && first == second;
}

app.MapGet("/api/lookup", async (string query, BookMetadataService metadata, IConfiguration configuration, string? source) =>
{
    if (string.IsNullOrWhiteSpace(query))
        return Results.BadRequest(new { error = "Skriv inn tittel, forfatter eller ISBN." });
    try
    {
        if (string.Equals(source, "openlibrary", StringComparison.OrdinalIgnoreCase))
        {
            try
            {
                return Results.Ok(new { books = await metadata.SearchOpenLibraryOnlyAsync(query), source = "openlibrary" });
            }
            catch (Exception exception) when (exception is HttpRequestException or JsonException)
            {
                return Results.Problem("Open Library-søket feilet. Prøv igjen senere.", statusCode: 503);
            }
        }
        var result = await metadata.SearchWithSourceAsync(query, configuration["GoogleBooks:ApiKey"]);
        return Results.Ok(new { books = result.Books, source = result.Source });
    }
    catch (MetadataLookupException exception)
    {
        return Results.Problem(exception.Message, statusCode: 503);
    }
});

app.MapGet("/api/wishlists", async (LibraryStore store) =>
    Results.Ok(await store.GetWishlistsAsync()));

app.MapPost("/api/wishlists", async (Wishlist wishlist, LibraryStore store) =>
{
    if (string.IsNullOrWhiteSpace(wishlist.Title))
        return Results.BadRequest(new { error = "Ønskelisten må ha et navn." });
    wishlist.Id = Guid.NewGuid().ToString("N");
    await store.SaveWishlistAsync(wishlist);
    return Results.Ok(wishlist);
});

app.MapDelete("/api/wishlists/list", async (string title, LibraryStore store) =>
    await store.DeleteWishlistListAsync(title) ? Results.NoContent() : Results.NotFound());

app.MapDelete("/api/wishlists/{id}", async (string id, LibraryStore store) =>
    await store.DeleteWishlistAsync(id) ? Results.NoContent() : Results.NotFound());

app.MapPost("/api/import/files", async (
    HttpRequest request,
    LibraryStore store,
    BookMetadataService metadata,
    ILogger<Program> logger) =>
{
    if (!request.HasFormContentType)
        return Results.BadRequest(new { error = "Last opp EPUB-filer som multipart/form-data." });

    var form = await request.ReadFormAsync();
    var epubFiles = form.Files
        .Where(file => Path.GetExtension(file.FileName).Equals(".epub", StringComparison.OrdinalIgnoreCase))
        .ToList();
    var candidates = new (Book Book, IFormFile File, string FileName)[epubFiles.Count];
    var metadataLookupFailures = 0;
    await Parallel.ForEachAsync(Enumerable.Range(0, epubFiles.Count), new ParallelOptions
    {
        MaxDegreeOfParallelism = Math.Min(4, Math.Max(1, Environment.ProcessorCount))
    }, async (index, cancellationToken) =>
    {
        var file = epubFiles[index];
        var safeName = Path.GetFileName(file.FileName);
        var book = await EpubMetadata.ReadAsync(file, safeName);
        if (!string.IsNullOrWhiteSpace(book.Isbn))
        {
            try
            {
                var match = await metadata.SearchAsync(book.Isbn);
                var found = match.FirstOrDefault();
                if (found is not null)
                {
                    book.Title = string.IsNullOrWhiteSpace(book.Title) ? found.Title : book.Title;
                    if (book.Authors is not { Count: > 0 }) book.Authors = found.Authors;
                    if (string.IsNullOrWhiteSpace(book.Genre)) book.Genre = found.Genre;
                    book.PageCount ??= found.PageCount;
                }
            }
            catch (Exception exception) when (exception is MetadataLookupException or HttpRequestException or JsonException)
            {
                Interlocked.Increment(ref metadataLookupFailures);
                logger.LogWarning(exception, "Metadataoppslag feilet for EPUB {EpubFileName}; importerer metadata fra EPUB-filen.", safeName);
            }
        }
        if (string.IsNullOrWhiteSpace(book.Title))
            book.Title = Path.GetFileNameWithoutExtension(safeName);
        candidates[index] = (book, file, safeName);
    });

    var result = await store.ImportEpubsAsync(candidates);
    return Results.Ok(new
    {
        imported = result.Imported.Count,
        skipped = result.Skipped,
        merged = result.Merged,
        metadataLookupFailures,
        books = result.Imported
    });
});

app.MapPost("/api/import/csv", async (HttpRequest request, LibraryStore store) =>
{
    using var reader = new StreamReader(request.Body, Encoding.UTF8);
    var rows = ParseCsv(await reader.ReadToEndAsync()).ToList();
    if (rows.Count < 2)
        return Results.BadRequest(new { error = "CSV-filen må ha overskrifter og minst én bok." });
    var headers = rows[0].Select((value, index) => (Key: NormalizeHeader(value), Index: index))
        .Where(pair => pair.Key.Length > 0).ToDictionary(pair => pair.Key, pair => pair.Index);
    string Value(List<string> row, params string[] names)
    {
        var index = names.Select(NormalizeHeader).Where(headers.ContainsKey).Select(name => headers[name]).FirstOrDefault(-1);
        return index >= 0 && index < row.Count ? row[index].Trim() : "";
    }

    var candidates = new List<Book>();
    foreach (var row in rows.Skip(1))
    {
        var title = Value(row, "title", "book title", "name");
        if (string.IsNullOrWhiteSpace(title)) continue;
        var authors = Value(row, "author", "authors").Split(';', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries).ToList();
        var book = new Book
        {
            Title = title,
            Authors = authors,
            Isbn = Value(row, "isbn", "isbn13", "isbn-13", "isbn10"),
            Genre = Value(row, "genre", "subject"),
            Format = ParseFormat(Value(row, "format", "media")),
            Read = ParseRead(Value(row, "read", "status")),
            ReadYear = int.TryParse(Value(row, "read year", "readyear", "year read", "leseår", "lest år"), out var readYear) ? readYear : null
        };
        candidates.Add(book);
    }
    var result = await store.ImportBooksAsync(candidates);
    return Results.Ok(new { imported = result.Imported.Count, skipped = result.Skipped, merged = result.Merged });
});

app.MapPost("/api/import/kindle", async (HttpRequest request, LibraryStore store) =>
{
    using var reader = new StreamReader(request.Body, Encoding.UTF8);
    var rows = ParseCsv(await reader.ReadToEndAsync()).ToList();
    if (rows.Count < 2)
        return Results.BadRequest(new { error = "CSV-filen må ha overskrifter og minst én bok." });

    var headers = rows[0].Select((value, index) => (Key: NormalizeHeader(value), Index: index))
        .Where(pair => pair.Key.Length > 0).ToDictionary(pair => pair.Key, pair => pair.Index);
    var titleHeaders = new[]
    {
        "title", "book title", "name", "content title", "product title", "product name",
        "item title", "publication title", "kindle title"
    };
    if (!titleHeaders.Select(NormalizeHeader).Any(headers.ContainsKey))
        return Results.BadRequest(new { error = "CSV-filen må ha en tittelfeltkolonne, for eksempel title eller book title." });

    string Value(List<string> row, params string[] names)
    {
        var index = names.Select(NormalizeHeader).Where(headers.ContainsKey)
            .Select(name => headers[name]).FirstOrDefault(-1);
        return index >= 0 && index < row.Count ? row[index].Trim() : "";
    }

    var candidates = rows.Skip(1).Select(row => new Book
    {
        Title = Value(row, titleHeaders),
        Authors = Value(row, "author", "authors", "creator", "author name", "contributors")
            .Split(';', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries).ToList(),
        Isbn = Value(row, "isbn", "isbn13", "isbn-13", "isbn10"),
        AmazonAsin = Value(row, "asin", "amazon asin", "product asin", "content asin", "kindle asin"),
        Format = BookFormat.Ebook,
        IsKindle = true
    }).ToList();

    var result = await store.ImportKindleBooksAsync(candidates);
    return Results.Ok(new { imported = result.Imported, alreadyInLibrary = result.Matched, skipped = result.Skipped });
});

app.MapGet("/api/books/export", async (string ids, LibraryStore store) =>
{
    var idSet = ids.Split(',', StringSplitOptions.RemoveEmptyEntries).ToHashSet(StringComparer.OrdinalIgnoreCase);
    var books = (await store.GetBooksAsync()).Where(book => idSet.Contains(book.Id)).ToList();
    var csv = new StringBuilder("title,authors,isbn,genre,format,read,readYear,pages,positions,series\n");
    foreach (var book in books)
        csv.AppendLine(string.Join(',', new[] { book.Title, string.Join("; ", book.Authors), book.Isbn, book.Genre,
            book.Format.ToString(), book.Read ? "true" : "false", book.ReadYear?.ToString() ?? "", book.PageCount?.ToString() ?? "", book.EpubPositions?.ToString() ?? "", book.Series }
            .Select(CsvEscape)));
    return Results.File(Encoding.UTF8.GetBytes(csv.ToString()), "text/csv; charset=utf-8", "bokhvelv-eksport.csv");
});

app.MapGet("/api/backup", async (LibraryStore store) =>
    Results.File(await store.CreateBackupAsync(), "application/zip", $"bokhvelv-sikkerhetskopi-{DateTime.Now:yyyyMMdd-HHmmss}.zip"));

app.MapPost("/api/backup/restore", async (HttpRequest request, LibraryStore store) =>
{
    if (!request.HasFormContentType) return Results.BadRequest(new { error = "Last opp en zip- eller json-fil." });
    var form = await request.ReadFormAsync();
    var files = new Dictionary<string, byte[]>();
    foreach (var file in form.Files)
    {
        await using var input = file.OpenReadStream();
        using var memory = new MemoryStream();
        await input.CopyToAsync(memory);
        if (file.FileName.EndsWith(".zip", StringComparison.OrdinalIgnoreCase))
        {
            try
            {
                memory.Position = 0;
                using var archive = new ZipArchive(memory, ZipArchiveMode.Read);
                foreach (var entry in archive.Entries.Where(entry => entry.Name.EndsWith(".json", StringComparison.OrdinalIgnoreCase)))
                {
                    if (entry.Length > 200L * 1024 * 1024) return Results.BadRequest(new { error = "Filen er for stor." });
                    using var entryStream = entry.Open();
                    using var entryMemory = new MemoryStream();
                    await entryStream.CopyToAsync(entryMemory);
                    files[entry.Name] = entryMemory.ToArray();
                }
            }
            catch (InvalidDataException)
            {
                return Results.BadRequest(new { error = "Zip-filen er ugyldig." });
            }
        }
        else
            files[file.FileName] = memory.ToArray();
    }
    try
    {
        var restored = await store.RestoreBackupAsync(files);
        return Results.Ok(new { restored });
    }
    catch (InvalidDataException exception)
    {
        return Results.BadRequest(new { error = exception.Message });
    }
});

app.MapPost("/api/kindle/send", async (SendRequest request, LibraryStore store, IConfiguration configuration) =>
{
    var smtpHost = configuration["Gmail:SmtpHost"];
    var smtpUser = configuration["Gmail:Username"];
    var smtpPassword = configuration["Gmail:AppPassword"];
    var sender = configuration["Gmail:From"] ?? smtpUser;
    if (string.IsNullOrWhiteSpace(smtpHost) || string.IsNullOrWhiteSpace(smtpUser)
        || string.IsNullOrWhiteSpace(smtpPassword) || string.IsNullOrWhiteSpace(sender))
        return Results.Problem("Gmail er ikke konfigurert. Fyll inn Gmail-innstillingene i appsettings.json.", statusCode: 503);
    if (!MailAddress.TryCreate(request.Recipient, out _))
        return Results.BadRequest(new { error = "Mottakeradressen er ugyldig." });

    var idSet = request.BookIds.ToHashSet(StringComparer.OrdinalIgnoreCase);
    var books = (await store.GetBooksAsync()).Where(book => idSet.Contains(book.Id)).ToList();
    var attachments = books.SelectMany(book => new[] { book.EbookPath }.Concat(book.AdditionalEbookPaths ?? [])
        .Where(path => !string.IsNullOrWhiteSpace(path))
        .Select(path => (Book: book, Path: store.ResolveEbookPath(path!), FileName: path == book.EbookPath && !string.IsNullOrWhiteSpace(book.EbookFileName) ? book.EbookFileName! : System.IO.Path.GetFileName(path!))))
        .ToList();
    if (attachments.Count == 0)
        return Results.BadRequest(new { error = "Ingen valgte bøker har en lagret ebokfil." });

    var batches = new List<List<(Book Book, string Path, string FileName)>>();
    var current = new List<(Book Book, string Path, string FileName)>();
    long currentSize = 0;
    const long maxBytes = 14 * 1024 * 1024;
    foreach (var attachment in attachments)
    {
        if (!File.Exists(attachment.Path))
            return Results.NotFound(new { error = $"EPUB-filen for «{attachment.Book.Title}» mangler på serveren." });
        var size = new FileInfo(attachment.Path).Length;
        if (size > maxBytes)
            return Results.BadRequest(new { error = $"«{attachment.Book.Title}» er for stor til å sendes innenfor grensen på 20 MB per e-post." });
        if (current.Count > 0 && currentSize + size > maxBytes)
        {
            batches.Add(current);
            current = new List<(Book Book, string Path, string FileName)>();
            currentSize = 0;
        }
        current.Add(attachment);
        currentSize += size;
    }
    if (current.Count > 0) batches.Add(current);

    using var client = new SmtpClient(smtpHost, int.TryParse(configuration["Gmail:SmtpPort"], out var port) ? port : 587)
    {
        EnableSsl = true,
        Credentials = new NetworkCredential(smtpUser, smtpPassword)
    };
    for (var index = 0; index < batches.Count; index++)
    {
        using var message = new MailMessage(sender!, request.Recipient)
        {
            Subject = batches.Count == 1 ? "Bøker til Kindle" : $"Bøker til Kindle ({index + 1}/{batches.Count})",
            Body = $"Vedlagt følger bokbatch {index + 1} av {batches.Count}. Sendt fra Bokhylle."
        };
        foreach (var attachment in batches[index])
            message.Attachments.Add(new Attachment(attachment.Path, attachment.FileName));
        await client.SendMailAsync(message);
    }
    return Results.Ok(new { batches = batches.Count, books = books.Count, files = attachments.Count });
});

app.Run();

static string NormalizeHeader(string value) => new(value.Where(char.IsLetterOrDigit).Select(char.ToLowerInvariant).ToArray());
static bool ParseRead(string value) => value.Trim().ToLowerInvariant() is "true" or "yes" or "ja" or "read" or "lest" or "finished" or "complete" or "completed";
static BookFormat ParseFormat(string value)
{
    var normalized = value.Trim().ToLowerInvariant();
    if (normalized.Contains("both") || normalized.Contains("begge")) return BookFormat.Both;
    if (normalized.Contains("physical") || normalized.Contains("paper") || normalized.Contains("print") || normalized.Contains("fysisk")) return BookFormat.Physical;
    return BookFormat.Ebook;
}

static IEnumerable<List<string>> ParseCsv(string content)
{
    var rows = new List<List<string>>();
    var cells = new List<string>();
    var value = new StringBuilder();
    var inQuotes = false;
    for (var i = 0; i < content.Length; i++)
    {
        var c = content[i];
        if (c == '"')
        {
            if (inQuotes && i + 1 < content.Length && content[i + 1] == '"') { value.Append('"'); i++; }
            else inQuotes = !inQuotes;
        }
        else if (c == ',' && !inQuotes)
        {
            cells.Add(value.ToString());
            value.Clear();
        }
        else if ((c == '\r' || c == '\n') && !inQuotes)
        {
            if (c == '\r' && i + 1 < content.Length && content[i + 1] == '\n') i++;
            cells.Add(value.ToString());
            if (cells.Any(cell => cell.Length > 0)) rows.Add(cells);
            cells = [];
            value.Clear();
        }
        else value.Append(c);
    }
    if (value.Length > 0 || cells.Count > 0)
    {
        cells.Add(value.ToString());
        if (cells.Any(cell => cell.Length > 0)) rows.Add(cells);
    }
    return rows;
}

static string CsvEscape(string value) => "\"" + value.Replace("\"", "\"\"") + "\"";
