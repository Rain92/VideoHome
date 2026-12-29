namespace VideoHome.Services;

// What the video folder holds, addressed by the /video/... paths the browser and the shared
// state use.
public sealed class VideoLibrary
{
    private static readonly (string Label, string Suffix)[] CaptionSuffixes =
        [("English", ""), ("English", ".en"), ("Vietnamese", ".vn"), ("Vietnamese", ".vi")];

    // In order of preference: a .vtt next to a .srt of the same name is usually the same
    // subtitles with the timing corrected.
    private static readonly string[] CaptionFormats = [".vtt", ".srt"];

    private readonly string _videoPath;
    private readonly string _mapTo;

    public VideoLibrary(IConfiguration config)
    {
        _videoPath = config.GetSection("VideoMapping")["VideoPath"] ?? "";
        _mapTo = config.GetSection("VideoMapping")["MapTo"] ?? "";
    }

    // Whether a source from the past can still be played. A YouTube source is our own
    // /youtube/{id} proxy path, which stays valid indefinitely because the stream behind it
    // is resolved fresh on request - unlike the signed googlevideo URL the app used to
    // broadcast, which expires within hours.
    public bool IsAvailable(string? source) => IsYoutube(source) || FileExists(source);

    public static bool IsYoutube(string? source) =>
        source is not null && source.StartsWith("/youtube/", StringComparison.Ordinal);

    public bool FileExists(string? webPath) =>
        TryMapToPhysical(webPath, out var physical) && File.Exists(physical);

    // Label and path of the subtitles lying next to a film.
    public List<(string Label, string Path)> FindCaptions(string source)
    {
        List<(string, string)> found = new();
        if (IsYoutube(source))
            return found;

        foreach (var (label, suffix) in CaptionSuffixes)
        {
            var path = CaptionFormats
                .Select(format => Path.ChangeExtension(source, suffix + format))
                .FirstOrDefault(FileExists);
            if (path is not null)
                found.Add((label, path));
        }

        return found;
    }

    // Reverse of the VideoMapping the file tree applies. Deliberately not a string Replace:
    // that rewrites every occurrence, so a file or folder named after the mount point comes
    // back with the library root spliced into the middle of the path.
    private bool TryMapToPhysical(string? webPath, out string physical)
    {
        physical = "";

        if (string.IsNullOrWhiteSpace(webPath))
            return false;

        // Remote sources (a resolved YouTube stream) cannot be restored: only the signed,
        // expiring URL was ever stored, never the video it came from. Tested by prefix
        // rather than with Uri.TryCreate, which happily parses a Linux path as a file: URI.
        if (webPath.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
            webPath.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            return false;

        if (string.IsNullOrEmpty(_mapTo) || string.IsNullOrEmpty(_videoPath))
            return false;

        if (!webPath.StartsWith(_mapTo, StringComparison.Ordinal))
            return false;

        // Anchored on a path segment, so a "/videos-elsewhere/..." path cannot ride in on
        // a "/video" mount point.
        var rest = webPath.Substring(_mapTo.Length);
        if (rest.Length > 0 && rest[0] != '/')
            return false;

        var root = Path.GetFullPath(_videoPath).TrimEnd(Path.DirectorySeparatorChar);
        var candidate = Path.GetFullPath(Path.Combine(root, rest.TrimStart('/')));

        // Keeps a garbage or hand-edited Source from turning File.Exists into a probe for
        // arbitrary paths outside the library.
        if (!candidate.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.Ordinal))
            return false;

        physical = candidate;
        return true;
    }
}
