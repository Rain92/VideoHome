using Microsoft.AspNetCore.Components.Server.Circuits;
using Microsoft.AspNetCore.SignalR.Client;

namespace VideoHome.Services;

// Tells a page whether its browser is actually there. The page and its hub connection both
// live on the server, so losing the browser is invisible to them: the hub connection stays up
// and the viewer stays in the list while every update meant for their player goes nowhere.
// Scoped, so there is one per circuit.
public sealed class CircuitConnection : CircuitHandler
{
    public bool IsConnected { get; private set; } = true;

    // Raised with the new value of IsConnected.
    public event Action<bool>? Changed;

    public override Task OnConnectionUpAsync(Circuit circuit, CancellationToken cancellationToken) => Set(true);

    public override Task OnConnectionDownAsync(Circuit circuit, CancellationToken cancellationToken) => Set(false);

    private Task Set(bool connected)
    {
        if (IsConnected != connected)
        {
            IsConnected = connected;
            Changed?.Invoke(connected);
        }

        return Task.CompletedTask;
    }
}

// The default policy gives up for good after four attempts (about 40 seconds), which leaves a
// page that looks fine and never syncs again. The page is disposed along with its circuit, so
// there is always something that ends this.
public sealed class KeepRetryingPolicy : IRetryPolicy
{
    public TimeSpan? NextRetryDelay(RetryContext retryContext) =>
        TimeSpan.FromSeconds(Math.Min(10, retryContext.PreviousRetryCount * 2));
}
