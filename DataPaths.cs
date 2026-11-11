namespace Bokhvelv;

public static class DataPaths
{
    // On Azure App Service the site folder is replaced on every deploy, while %HOME%/data survives deploys.
    private static string? _resolved;
    private static readonly object Sync = new();

    public static string Resolve(IHostEnvironment environment)
    {
        lock (Sync) return _resolved ??= ResolveCore(environment);
    }

    private static string ResolveCore(IHostEnvironment environment)
    {
        var legacy = Path.Combine(environment.ContentRootPath, "App_Data");
        var configured = Environment.GetEnvironmentVariable("BOKHVELV_DATA_DIR");
        string target;
        if (!string.IsNullOrWhiteSpace(configured))
            target = Path.GetFullPath(configured);
        else if (!string.IsNullOrEmpty(Environment.GetEnvironmentVariable("WEBSITE_SITE_NAME"))
                 && Environment.GetEnvironmentVariable("HOME") is { Length: > 0 } home)
            target = Path.Combine(home, "data", "Bokhvelv");
        else
            return legacy;

        Directory.CreateDirectory(target);
        MigrateMissingFiles(legacy, target);
        return target;
    }

    private static void MigrateMissingFiles(string source, string target)
    {
        if (!Directory.Exists(source) || string.Equals(Path.GetFullPath(source), Path.GetFullPath(target), StringComparison.OrdinalIgnoreCase))
            return;
        foreach (var file in Directory.EnumerateFiles(source, "*", SearchOption.AllDirectories))
        {
            var destination = Path.Combine(target, Path.GetRelativePath(source, file));
            if (File.Exists(destination)) continue;
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
                File.Copy(file, destination);
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }
}
