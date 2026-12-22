// The browser half of SyncPlayer.razor: drives the <video> element, tells the server what the
// viewer did, and runs the controls.
//
// Everything a viewer touches is handled here and takes effect immediately; the server hears
// about it through the element's own events. That also covers what bypasses our buttons, like
// media keys or the picture-in-picture window.
(() => {
    'use strict';

    const SKIP_SECONDS = 10;
    const IDLE_MS = 2500;
    // Closer than this counts as in sync; a seek would only cause a stutter.
    const SYNC_TOLERANCE = 0.5;
    // How long an event we caused may take to show up before we stop waiting for it.
    const SETTLE_MS = 10000;
    // How long the server may take to hear about a click before its commands count again.
    const REPORT_MS = 3000;
    // Long enough to tell a double click (full screen) from a click (pause). Acting on the
    // first click right away would pause and resume the film for everyone.
    const DOUBLE_CLICK_MS = 220;

    const players = new Map();

    // Private browsing and blocked storage throw on access.
    const store = {
        get(key) { try { return localStorage.getItem('videohome.' + key); } catch { return null; } },
        set(key, value) { try { localStorage.setItem('videohome.' + key, value); } catch { /* not kept */ } },
    };

    function clock(seconds) {
        const s = Math.max(0, Math.floor(seconds || 0));
        const two = n => String(n).padStart(2, '0');
        const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
        return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
    }

    class Player {
        constructor(root, dotnet) {
            this.root = root;
            this.dotnet = dotnet;
            this.video = root.querySelector('video');
            this.$ = name => root.querySelector('.player-' + name);

            // Events our own calls are still going to raise, and events a viewer's click will.
            this.expected = new Set();
            this.byViewer = new Set();
            this.deadline = 0;

            // See SyncPlayer.razor.
            this.loads = 0;
            this.reports = 0;
            this.reportedAt = -Infinity;

            this.loading = false;
            this.queued = null;     // where to go once the source has loaded
            this.blocked = false;   // autoplay was refused, waiting for a tap
            this.firstLoad = true;
            this.drag = null;       // 0..1 while the seek bar is held

            this.ac = new AbortController();
            this.initVideo();
            this.initControls();
            this.initSeekBar();
            this.initCaptions();
            this.paint();
        }

        on(target, types, handler, options = {}) {
            for (const type of types.split(' '))
                target.addEventListener(type, handler, { signal: this.ac.signal, ...options });
        }

        flag(name, on) { this.root.classList.toggle(name, !!on); }

        get duration() { return Number.isFinite(this.video.duration) ? this.video.duration : 0; }

        /* ---------- Sync ---------- */

        state() {
            return {
                time: this.video.currentTime, paused: this.video.paused, duration: this.duration,
                load: this.loads, reports: this.reports,
            };
        }

        expect(events) {
            this.expected = new Set(events);
            this.deadline = performance.now() + SETTLE_MS;
        }

        report(type) {
            if (this.byViewer.delete(type)) {
                // A click counts even while an update from the others is still settling.
                this.expected.clear();
            } else {
                if (performance.now() > this.deadline)
                    this.expected.clear();
                const ours = this.loading || this.expected.size > 0;
                this.expected.delete(type);
                if (ours) return;
            }
            this.reports++;
            this.reportedAt = performance.now();
            this.notify('OnPlayerEvent', { type, ...this.state() });
        }

        // While the connection is down this fails; rejoining asks for the state again.
        notify(method, ...args) {
            try { this.dotnet.invokeMethodAsync(method, ...args).catch(() => { }); } catch { /* same */ }
        }

        load(src, number) {
            const v = this.video, home = window.videoHome;
            this.loads = number;
            this.reports = 0;
            this.expected.clear();
            this.byViewer.clear();
            this.queued = null;
            this.setBlocked(false);
            this.loading = true;
            this.flag('is-error', false);
            this.flag('is-buffering', true);
            this.flag('has-video', true);

            v.pause();
            home.detachDash?.();
            v.removeAttribute('src');
            v.load();

            // The very first source starts muted, or the browser would not let it play.
            if (!this.firstLoad && !this.mutedByViewer) v.muted = false;
            this.firstLoad = false;

            // The state always names the manifest. A browser that cannot run dash.js plays
            // "/youtube/{id}", the single 360p file, instead of "/youtube/{id}/manifest.mpd".
            const dash = src.endsWith('/manifest.mpd');
            if (!dash || !home.attachDash?.(src))
                v.src = dash ? src.slice(0, src.lastIndexOf('/')) : src;
            this.paint();
        }

        onLoaded() {
            this.loading = false;
            this.flag('is-buffering', false);
            clearTimeout(this.kick);
            const q = this.queued;
            this.queued = null;
            // The others kept watching while this was loading.
            if (q) this.apply(q.time + (q.playing ? (performance.now() - q.at) / 1000 : 0), q.playing);
        }

        drive(time, playing, reportsSeen) {
            // Sent before the server heard of the viewer's latest click, which will win over it:
            // obeying now would undo the click here while everyone else follows it.
            if (reportsSeen < this.reports && performance.now() - this.reportedAt < REPORT_MS) return;
            this.apply(time, playing);
        }

        apply(time, playing) {
            const v = this.video;
            if (this.loading) {
                this.queued = { time, playing, at: performance.now() };
                // Some mobile browsers fetch nothing until playback is asked for.
                clearTimeout(this.kick);
                if (playing) this.kick = setTimeout(() => this.loading && v.play().catch(() => { }), 5000);
                return;
            }

            // Only what will really happen: play() on a playing element raises nothing, and
            // waiting for it would swallow the viewer's next action.
            const seek = Math.abs(v.currentTime - time) > SYNC_TOLERANCE;
            const events = seek ? ['seeked'] : [];
            if (playing && (seek || v.paused)) events.push('playing');
            if (!playing && !v.paused) events.push('pause');
            this.expect(events);

            // Seek first, or a moment of the wrong scene is shown.
            if (seek) v.currentTime = time;
            if (playing) this.play();
            else {
                this.setBlocked(false);
                v.pause();
            }
        }

        async play() {
            const v = this.video;
            try {
                await v.play();
                this.setBlocked(false);
            } catch (e) {
                this.byViewer.delete('play');
                if (e.name !== 'NotAllowedError') return;
                if (!v.muted) {
                    v.muted = true;
                    return this.play();
                }
                this.expected.delete('playing');
                this.setBlocked(true);
            }
        }

        setBlocked(on) {
            this.blocked = on;
            this.flag('is-blocked', on);
        }

        /* ---------- What the viewer does ---------- */

        toggle() {
            const v = this.video;
            if (!v.currentSrc || this.loading) return;
            if (this.soundPending) this.setMuted(false);

            if (this.blocked) {
                // Start right here, inside the tap, then let the server say where the others
                // are. Reporting this as "play" would drag them back to our position.
                this.setBlocked(false);
                this.expect(['playing']);
                this.play();
                this.notify('OnJoin');
                return;
            }

            this.byViewer.add(v.paused ? 'play' : 'pause');
            if (v.paused) this.play(); else v.pause();
        }

        seekTo(time) {
            if (!this.duration || this.loading) return;
            this.byViewer.add('seeking');
            this.video.currentTime = Math.min(Math.max(0, time), this.duration);
            this.paint();
        }

        skip(seconds) {
            this.seekTo(this.video.currentTime + seconds);
            this.wake();
        }

        setMuted(muted) {
            this.mutedByViewer = muted;
            this.video.muted = muted;
            if (!muted && this.video.volume === 0) this.video.volume = 0.5;
        }

        // Muted by us to be allowed to start, not by the viewer.
        get soundPending() { return this.video.muted && !this.mutedByViewer; }

        toggleFullscreen() {
            const doc = document, root = this.root;
            if (doc.fullscreenElement || doc.webkitFullscreenElement)
                (doc.exitFullscreen || doc.webkitExitFullscreen).call(doc);
            else if (root.requestFullscreen || root.webkitRequestFullscreen)
                (root.requestFullscreen || root.webkitRequestFullscreen).call(root);
            else
                this.video.webkitEnterFullscreen?.();   // iPhone: only the video itself
        }

        act(name) {
            switch (name) {
                case 'toggle': this.toggle(); break;
                case 'back': this.skip(-SKIP_SECONDS); break;
                case 'forward': this.skip(SKIP_SECONDS); break;
                case 'mute': this.setMuted(!this.video.muted); break;
                case 'unmute': this.setMuted(false); break;
                case 'captions': this.flag('is-menu', !this.root.classList.contains('is-menu')); break;
                case 'fullscreen': this.toggleFullscreen(); break;
                case 'pip':
                    (document.pictureInPictureElement
                        ? document.exitPictureInPicture()
                        : this.video.requestPictureInPicture()).catch(() => { });
                    break;
            }
        }

        /* ---------- Wiring ---------- */

        initVideo() {
            const v = this.video;
            v.muted = true;
            const volume = parseFloat(store.get('volume'));
            if (volume >= 0 && volume <= 1) v.volume = volume;

            this.on(v, 'play playing pause seeking seeked', e => this.report(e.type));
            this.on(v, 'loadedmetadata', () => this.onLoaded());
            this.on(v, 'error', () => {
                if (!v.getAttribute('src')) return;
                this.loading = false;
                this.flag('is-buffering', false);
                this.flag('is-error', true);
            });

            this.on(v, 'waiting', () => this.flag('is-buffering', true));
            this.on(v, 'playing canplay seeked pause', () => this.flag('is-buffering', this.loading));
            this.on(v, 'play pause', () => {
                this.flag('is-paused', v.paused);
                this.wake();
            });
            this.on(v, 'timeupdate durationchange progress seeking', () => this.paint());
            this.on(v, 'volumechange', () => {
                this.paintVolume();
                store.set('volume', v.volume);
            });
            this.paintVolume();
        }

        initControls() {
            const { root, video } = this;
            let pointer = 'mouse', clicks = null;

            this.on(root, 'pointerdown', e => { pointer = e.pointerType; }, { capture: true });
            this.on(root, 'click', e => {
                const button = e.target.closest('[data-act]');
                if (!e.target.closest('.player-captions')) this.flag('is-menu', false);
                if (button) {
                    this.act(button.dataset.act);
                    this.wake();
                    return;
                }
                if (e.target !== video && !e.target.matches('.player-center, .player-cues')) return;

                root.focus({ preventScroll: true });
                if (pointer !== 'mouse') {
                    // A finger has no hover: the first tap brings the controls up.
                    if (root.classList.contains('is-idle')) this.wake(); else this.sleep();
                } else if (clicks) {
                    clearTimeout(clicks);
                    clicks = null;
                    this.toggleFullscreen();
                } else {
                    clicks = setTimeout(() => { clicks = null; this.toggle(); }, DOUBLE_CLICK_MS);
                }
            });

            this.on(root, 'pointermove', e => { if (e.pointerType === 'mouse') this.wake(); });
            this.on(root, 'pointerleave', e => { if (e.pointerType === 'mouse') this.sleep(); });
            this.on(root, 'focusin', () => this.wake());

            const level = this.$('level');
            this.on(level, 'input', () => {
                video.volume = level.valueAsNumber;
                this.mutedByViewer = video.muted = video.volume === 0;
            });

            this.on(document, 'fullscreenchange webkitfullscreenchange', () =>
                this.flag('is-fullscreen', (document.fullscreenElement || document.webkitFullscreenElement) === root));
            this.flag('has-pip', document.pictureInPictureEnabled && video.requestPictureInPicture);

            // Only when nothing else has the focus: the file tree uses the arrow keys too.
            this.on(document, 'keydown', e => {
                if (e.ctrlKey || e.metaKey || e.altKey) return;
                if (e.target !== document.body && !root.contains(e.target)) return;
                const onButton = e.target.closest('button');
                if (e.target === level && e.key.startsWith('Arrow')) return;

                switch (e.key) {
                    case ' ': if (onButton) return; this.act('toggle'); break;
                    case 'k': this.act('toggle'); break;
                    case 'ArrowLeft': case 'j': this.act('back'); break;
                    case 'ArrowRight': case 'l': this.act('forward'); break;
                    case 'm': this.act('mute'); break;
                    case 'f': this.act('fullscreen'); break;
                    case 'c': this.nextCaptions(); break;
                    case 'Escape': this.flag('is-menu', false); return;
                    default: return;
                }
                e.preventDefault();
                this.wake();
            });
        }

        initSeekBar() {
            const bar = this.$('seek');
            const at = e => {
                const box = bar.getBoundingClientRect();
                return Math.min(1, Math.max(0, (e.clientX - box.left) / box.width));
            };
            const tip = e => {
                const x = at(e), half = 30 / bar.clientWidth;
                this.$('tip').textContent = clock(x * this.duration);
                bar.style.setProperty('--tip', Math.min(1 - half, Math.max(half, x)));
            };

            this.on(bar, 'pointerdown', e => {
                if (!this.duration || e.button) return;
                bar.setPointerCapture(e.pointerId);
                this.drag = at(e);
                this.flag('is-dragging', true);
                tip(e);
                this.paint();
            });
            this.on(bar, 'pointermove', e => {
                tip(e);
                if (this.drag === null) return;
                this.drag = at(e);
                this.paint();
                this.wake();
            });
            // Sent once, where the viewer lets go: every stop along the way would make the
            // others seek and buffer there as well.
            this.on(bar, 'pointerup pointercancel', e => {
                if (this.drag === null) return;
                const target = this.drag * this.duration;
                this.drag = null;
                this.flag('is-dragging', false);
                if (e.type === 'pointerup') this.seekTo(target);
                this.paint();
            });
        }

        wake() {
            this.flag('is-idle', false);
            clearTimeout(this.idleTimer);
            this.idleTimer = setTimeout(() => this.sleep(), IDLE_MS);
        }

        sleep() {
            clearTimeout(this.idleTimer);
            // CSS keeps the controls up while paused, so there is no need to check that here.
            if (this.drag !== null || this.root.classList.contains('is-menu')) return;
            this.flag('is-idle', true);
        }

        paint() {
            const v = this.video, d = this.duration, bar = this.$('seek');
            const now = this.drag !== null ? this.drag * d : v.currentTime;
            let buffered = 0;
            for (let i = 0; i < v.buffered.length; i++)
                if (v.buffered.start(i) <= v.currentTime + 0.5) buffered = Math.max(buffered, v.buffered.end(i));

            bar.style.setProperty('--played', d ? now / d : 0);
            bar.style.setProperty('--buffered', d ? buffered / d : 0);
            bar.setAttribute('aria-valuemax', Math.round(d));
            bar.setAttribute('aria-valuenow', Math.round(now));
            bar.setAttribute('aria-valuetext', `${clock(now)} of ${clock(d)}`);
            this.$('now').textContent = clock(now);
            this.$('total').textContent = clock(d);
        }

        paintVolume() {
            const v = this.video, level = this.$('level');
            const shown = v.muted ? 0 : v.volume;
            level.value = shown;
            level.style.setProperty('--level', shown);
            this.flag('is-muted', v.muted || v.volume === 0);
            this.flag('is-sound-pending', this.soundPending);
        }

        /* ---------- Subtitles ---------- */

        // Drawn by us instead of the browser, so they can move out of the way of the controls.
        // The choice is each viewer's own and is never synced.
        initCaptions() {
            const refresh = () => this.applyCaptions();
            this.trackWatch = new MutationObserver(refresh);
            this.trackWatch.observe(this.video, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'label'] });

            // The iPhone's own full screen player shows only what the browser draws.
            this.on(this.video, 'webkitbeginfullscreen', () => { if (this.track) this.track.mode = 'showing'; });
            this.on(this.video, 'timeupdate seeked', () => this.paintCues());
            this.on(this.video, 'webkitendfullscreen', () => { if (this.track) this.track.mode = 'hidden'; });
            refresh();
        }

        applyCaptions() {
            const tracks = [...this.video.querySelectorAll('track')].map(t => t.track);
            const wanted = store.get('captions');
            this.track = wanted === 'off' ? null : tracks.find(t => t.label === wanted) || tracks[0] || null;

            for (const t of tracks) {
                t.mode = t === this.track ? 'hidden' : 'disabled';
                t.oncuechange = t === this.track ? () => this.paintCues() : null;
            }
            this.shownCues = null;
            this.paintCues();

            this.flag('has-captions', tracks.length);
            this.flag('is-captioned', this.track);
            const item = (text, value, on) => {
                const b = document.createElement('button');
                b.type = 'button';
                b.textContent = text;
                b.setAttribute('role', 'menuitemradio');
                b.setAttribute('aria-checked', on);
                b.onclick = () => { this.chooseCaptions(value); this.flag('is-menu', false); };
                return b;
            };
            this.$('menu').replaceChildren(
                item('Off', 'off', !this.track),
                ...tracks.map(t => item(t.label, t.label, t === this.track)));
        }

        chooseCaptions(value) {
            store.set('captions', value);
            this.applyCaptions();
        }

        nextCaptions() {
            const labels = ['off', ...[...this.video.querySelectorAll('track')].map(t => t.track.label)];
            this.chooseCaptions(labels[(labels.indexOf(this.track?.label ?? 'off') + 1) % labels.length]);
        }

        // By the clock rather than from activeCues: after a seek that can keep a line that is
        // already over.
        paintCues() {
            const now = this.video.currentTime;
            const cues = [...(this.track?.cues ?? [])].filter(c => c.startTime <= now && now < c.endTime);
            if (this.shownCues?.length === cues.length && cues.every((c, i) => c === this.shownCues[i])) return;
            this.shownCues = cues;
            this.$('cues').replaceChildren(...cues.map(cue => {
                const line = document.createElement('span');
                line.append(cue.getCueAsHTML());
                return line;
            }));
        }

        dispose() {
            this.ac.abort();
            this.trackWatch.disconnect();
            clearTimeout(this.idleTimer);
            clearTimeout(this.kick);
            window.videoHome.detachDash?.();
        }
    }

    window.videoHome = window.videoHome || {};
    window.videoHome.player = {
        init(id, root, dotnet) { players.set(id, new Player(root, dotnet)); },
        load(id, src, number) { players.get(id).load(src, number); },
        drive(id, time, playing, seen) { players.get(id).drive(time, playing, seen); },
        state(id) { return players.get(id).state(); },
        dispose(id) {
            players.get(id)?.dispose();
            players.delete(id);
        },
    };
})();
