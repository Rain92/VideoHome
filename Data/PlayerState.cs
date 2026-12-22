namespace VideoHome.Data;

// What the <video> element reported about itself. Load and Reports are SyncPlayer's own
// bookkeeping: which source this is about, and how many reports it had made by then.
public record PlayerState(double Time, bool Paused, double Duration, int Load = 0, int Reports = 0)
{
    public static readonly PlayerState Empty = new(0, true, 0);
}

// Something the viewer did. Events caused by our own calls are filtered out in player.js.
public record PlayerEvent(string Type, double Time, bool Paused, double Duration, int Load, int Reports)
    : PlayerState(Time, Paused, Duration, Load, Reports);
