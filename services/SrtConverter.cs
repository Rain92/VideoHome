using System.Text;
using System.Text.RegularExpressions;

namespace VideoHome.Services;

// Turns a SubRip file into WebVTT, the only subtitle format a <track> element reads.
//
// The two are close: WebVTT wants a header and a dot before the milliseconds. The number above
// each SubRip cue is a valid WebVTT cue identifier, and <i>, <b> and <u> mean the same in both.
public static partial class SrtConverter
{
    // Lenient about digits, because hand-edited files are: WebVTT insists on 00:00:00.000.
    [GeneratedRegex(@"^\s*(\d+):(\d+):(\d+)[,.](\d{1,3})\s*-->\s*(\d+):(\d+):(\d+)[,.](\d{1,3})")]
    private static partial Regex Timing();

    // {\an8} and the like: positioning borrowed from another format, which would show as text.
    [GeneratedRegex(@"\{\\[^}]*\}")]
    private static partial Regex Override();

    public static string ToVtt(byte[] srt)
    {
        var vtt = new StringBuilder("WEBVTT\n\n");

        using var reader = new StringReader(Decode(srt));
        while (reader.ReadLine() is { } line)
        {
            var timing = Timing().Match(line);
            vtt.Append(timing.Success
                    ? $"{Timestamp(timing, 1)} --> {Timestamp(timing, 5)}"
                    : Override().Replace(line, ""))
                .Append('\n');
        }

        return vtt.ToString();
    }

    private static string Timestamp(Match timing, int first)
    {
        string Part(int offset) => timing.Groups[first + offset].Value;

        // The last part is a fraction: ",5" is half a second, not five milliseconds.
        return $"{Part(0).PadLeft(2, '0')}:{Part(1).PadLeft(2, '0')}:{Part(2).PadLeft(2, '0')}.{Part(3).PadRight(3, '0')}";
    }

    // SubRip does not say how it is encoded. Anything that is not valid Unicode is taken for
    // Windows-1252, which is what older western European files use.
    private static string Decode(byte[] srt)
    {
        try
        {
            var strict = new UTF8Encoding(false, throwOnInvalidBytes: true);
            using var reader = new StreamReader(new MemoryStream(srt), strict, detectEncodingFromByteOrderMarks: true);
            return reader.ReadToEnd();
        }
        catch (DecoderFallbackException)
        {
            return CodePagesEncodingProvider.Instance.GetEncoding(1252)!.GetString(srt);
        }
    }
}
