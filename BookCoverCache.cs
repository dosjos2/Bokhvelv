using System.Net;
using System.Security.Cryptography;
using System.Text;

namespace Bokhvelv;

public sealed class BookCoverCache(HttpClient http, IWebHostEnvironment environment)
{
    private const int MaximumCoverBytes = 8 * 1024 * 1024;
    private static readonly HashSet<string> AllowedHosts = new(StringComparer.OrdinalIgnoreCase)
    {
        "covers.openlibrary.org",
        "books.google.com",
        "books.googleusercontent.com",
        "m.media-amazon.com",
        "images-na.ssl-images-amazon.com",
        "i.gr-assets.com",
        "images.gr-assets.com"
    };
    private readonly string _directory = Path.Combine(DataPaths.Resolve(environment), "covers");

    public bool IsMissing(string? coverUrl)
    {
        if (string.IsNullOrWhiteSpace(coverUrl)) return true;
        if (!coverUrl.StartsWith("/covers/", StringComparison.Ordinal)) return false;
        var fileName = Path.GetFileName(coverUrl);
        return fileName.Length == 0 || !File.Exists(Path.Combine(_directory, fileName));
    }

    public async Task<string?> CacheAsync(string? sourceUrl, CancellationToken cancellationToken = default)
    {
        if (!Uri.TryCreate(sourceUrl, UriKind.Absolute, out var uri) || !IsAllowed(uri))
            return null;

        using var response = await SendAllowedRequestAsync(uri, cancellationToken);
        if (!response.IsSuccessStatusCode)
            throw new HttpRequestException($"Cover-bilde svarte med HTTP {(int)response.StatusCode}.", null, response.StatusCode);

        var mediaType = response.Content.Headers.ContentType?.MediaType?.ToLowerInvariant();
        var extension = mediaType switch
        {
            "image/jpeg" => ".jpg",
            "image/png" => ".png",
            "image/webp" => ".webp",
            "image/gif" => ".gif",
            "image/avif" => ".avif",
            _ => null
        };
        if (extension is null
            || response.Content.Headers.ContentLength is > MaximumCoverBytes)
            return null;

        await using var input = await response.Content.ReadAsStreamAsync(cancellationToken);
        using var output = new MemoryStream();
        var buffer = new byte[32 * 1024];
        int read;
        while ((read = await input.ReadAsync(buffer, cancellationToken)) > 0)
        {
            if (output.Length + read > MaximumCoverBytes)
                return null;
            output.Write(buffer, 0, read);
        }
        if (output.Length == 0)
            return null;

        var hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(sourceUrl))).ToLowerInvariant();
        var fileName = $"{hash}{extension}";
        Directory.CreateDirectory(_directory);
        var destination = Path.Combine(_directory, fileName);
        if (!File.Exists(destination))
        {
            var temporary = Path.Combine(_directory, $"{Guid.NewGuid():N}.tmp");
            try
            {
                await File.WriteAllBytesAsync(temporary, output.ToArray(), cancellationToken);
                File.Move(temporary, destination, false);
            }
            catch (IOException) when (File.Exists(destination))
            {
                File.Delete(temporary);
            }
            catch
            {
                if (File.Exists(temporary)) File.Delete(temporary);
                throw;
            }
        }

        return $"/covers/{fileName}";
    }

    public async Task<string?> SaveUploadAsync(Stream input, string? mediaType, CancellationToken cancellationToken = default)
    {
        var extension = mediaType?.ToLowerInvariant() switch
        {
            "image/jpeg" => ".jpg",
            "image/png" => ".png",
            "image/webp" => ".webp",
            "image/gif" => ".gif",
            "image/avif" => ".avif",
            _ => null
        };
        if (extension is null) return null;

        using var output = new MemoryStream();
        var buffer = new byte[32 * 1024];
        int read;
        while ((read = await input.ReadAsync(buffer, cancellationToken)) > 0)
        {
            if (output.Length + read > MaximumCoverBytes) return null;
            output.Write(buffer, 0, read);
        }
        if (output.Length == 0) return null;

        var bytes = output.ToArray();
        var fileName = $"{Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant()}{extension}";
        Directory.CreateDirectory(_directory);
        var destination = Path.Combine(_directory, fileName);
        if (!File.Exists(destination))
            await File.WriteAllBytesAsync(destination, bytes, cancellationToken);
        return $"/covers/{fileName}";
    }

    private async Task<HttpResponseMessage> SendAllowedRequestAsync(Uri uri, CancellationToken cancellationToken)
    {
        for (var redirects = 0; ; redirects++)
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, uri);
            var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
            if ((int)response.StatusCode is < 300 or >= 400)
                return response;
            if (redirects >= 3 || response.Headers.Location is null)
                return response;

            var nextUri = response.Headers.Location.IsAbsoluteUri
                ? response.Headers.Location
                : new Uri(uri, response.Headers.Location);
            response.Dispose();
            if (!IsAllowed(nextUri))
                throw new HttpRequestException("Cover-bildet videresendte til en ikke-tillatt adresse.");
            uri = nextUri;
        }
    }

    private static bool IsAllowed(Uri uri) =>
        uri.Scheme == Uri.UriSchemeHttps
        && uri.IsDefaultPort
        && string.IsNullOrEmpty(uri.UserInfo)
        && (AllowedHosts.Contains(uri.Host)
            || uri.Host.Equals("archive.org", StringComparison.OrdinalIgnoreCase)
            || uri.Host.EndsWith(".archive.org", StringComparison.OrdinalIgnoreCase));
}
