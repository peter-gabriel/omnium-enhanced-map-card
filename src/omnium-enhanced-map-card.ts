import { LitElement, html, css, nothing } from 'lit';
import type { CardConfig, EntityConfig, Hass, ToolbarButton } from './types';
import { buildTrack, currentPosition, distance, type RawPoint, type Stop, type Track } from './track';
import { fetchHistory, fetchLevels, pointFromAttributes } from './history';
import { findGaps, type BatterySample, type SignalGap } from './signal';
import { asRecord, checkPin, createRecord, isPinFormat, isWeakPin, MAX_TRIES, PIN_LENGTH, withFailure, withSuccess, type PinRecord } from './pin';
import { loadGoogleMaps, mirrorGoogleStyles, onGoogleAuthFailure } from './google-loader';
import { strings, type Strings } from './i18n';
import { isApplePhone } from './device';
import { currentRange, dayRange, fromInputValue, isPastRange, isValidRange, MAX_RANGE_DAYS, toInputValue, type TimeRange } from './range';
import { osrmGeometry, osrmMatchParams, snapPath, type LatLng, type Matcher } from './snap';

declare const __VERSION__: string;
const VERSION = __VERSION__;
const PALETTE = ['#4285F4', '#EA4335', '#34A853', '#F9AB00', '#A142F4', '#12B5CB', '#E8710A', '#F538A0'];
const PERIODS = [
  { hours: 6, label: '6h' },
  { hours: 24, label: '24h' },
  { hours: 72, label: '3d' },
  { hours: 168, label: '7d' },
];
const ALL = '__all__';
/** the line gets stronger the more recent it is; number of opacity bands */
const FADE_STEPS = 6;

interface Person {
  id: string;
  name: string;
  color: string;
  gpsButton?: ToolbarButton;
  /** battery sensor from the config (otherwise found from the tracker's device) */
  battery?: string;
}

interface ZoneInfo {
  name: string;
  icon: string;
}

class OmniumEnhancedMapCard extends LitElement {
  static properties = {
    isPanel: { type: Boolean },
    layout: {},
    _selected: { state: true },
    _hours: { state: true },
    _tracks: { state: true },
    _loading: { state: true },
    _error: { state: true },
    _activeStop: { state: true },
    _tuning: { state: true },
    _showTuning: { state: true },
    _range: { state: true },
    _showRange: { state: true },
    _rangeDraft: { state: true },
    _timelineHidden: { state: true },
    _phoneBusy: { state: true },
    _phoneMsg: { state: true },
    _lock: { state: true },
    _pinMsg: { state: true },
    _pinBusy: { state: true },
  };

  declare isPanel: boolean;
  declare layout: string | undefined;
  declare _selected: string;
  declare _hours: number;
  declare _tracks: Record<string, Track>;
  declare _loading: boolean;
  declare _error: string | undefined;
  declare _activeStop: number | undefined;
  declare _tuning: Tuning;
  declare _showTuning: boolean;
  /** custom date/time window; undefined = the last `_hours` hours */
  declare _range: TimeRange | undefined;
  declare _showRange: boolean;
  declare _rangeDraft: { start: string; end: string; invalid?: boolean };
  declare _timelineHidden: boolean;
  declare _phoneBusy: boolean;
  declare _phoneMsg: string | undefined;
  /** PIN lock: off, reading the stored PIN, creating one (two steps), asking for it, or open */
  declare _lock: 'off' | 'checking' | 'create' | 'confirm' | 'locked' | 'open';
  declare _pinMsg: string | undefined;
  declare _pinBusy: boolean;

  private _config!: CardConfig;
  private _hass?: Hass;
  private _persons: Person[] = [];
  private _points: Record<string, RawPoint[]> = {};
  private _lastSeen: Record<string, string> = {};
  /** battery readings per person, and the sensor they came from */
  private _battery: Record<string, BatterySample[]> = {};
  private _batteryIds: Record<string, string> = {};
  private _lastBattery: Record<string, string> = {};
  /** periods the phone stopped reporting, per person */
  private _gaps: Record<string, SignalGap[]> = {};
  private _gapMarkers: google.maps.marker.AdvancedMarkerElement[] = [];
  private _map?: google.maps.Map;
  private _lines: google.maps.Polyline[] = [];
  private _stopMarkers: google.maps.marker.AdvancedMarkerElement[] = [];
  private _personMarkers = new Map<string, google.maps.marker.AdvancedMarkerElement>();
  private _recomputeTimer?: number;
  private _cleanups: (() => void)[] = [];
  private _initStarted = false;
  private _pinRecord?: PinRecord;
  /** first entry while creating a PIN */
  private _pinFirst?: string;
  private _lastActivity = 0;
  private _idleTimer?: number;
  private _lockoutTimer?: number;
  private _prevButtonStates: Record<string, unknown> = {};
  /** paths actually drawn: the track path, or its road-snapped version */
  private _display: Record<string, RawPoint[]> = {};
  private _snapRun = 0;
  private _snapWarned = false;

  constructor() {
    super();
    this.isPanel = false;
    this._selected = ALL;
    this._hours = 24;
    this._tracks = {};
    this._loading = false;
    this._timelineHidden = loadTimelineHidden();
    this._showRange = false;
    this._rangeDraft = { start: '', end: '' };
  }

  // ---------- HA card API ----------

  static getStubConfig(hass: Hass) {
    return {
      api_key: '',
      entities: Object.keys(hass.states).filter((id) => id.startsWith('person.')),
    };
  }

  setConfig(config: CardConfig) {
    const t = strings(navigator.language);
    if (!config.api_key) throw new Error(t.errApiKey);
    if (!Array.isArray(config.entities) || config.entities.length === 0) throw new Error(t.errEntities);
    this._config = config;
    this._persons = config.entities.map((e, i) => {
      const ec: EntityConfig = typeof e === 'string' ? { entity: e } : e;
      return {
        id: ec.entity,
        name: ec.name ?? '',
        color: ec.color ?? PALETTE[i % PALETTE.length],
        gpsButton: ec.gps_button && gpsToggle(ec.gps_button),
        battery: ec.battery,
      };
    });
    this._hours = config.hours_to_show ?? 24;
    this._tuning = { ...this._defaultTuning(), ...loadTuning() };
    this._selected = this._persons[0].id;
    this._lock ??= config.pin_lock ? 'checking' : 'off';
    // with a PIN, trip geometry is not left in the browser's storage
    if (config.pin_lock) forgetSnapCache();
  }

  set hass(hass: Hass) {
    const first = !this._hass;
    this._hass = hass;
    const watched = [...(this._config?.buttons ?? []), ...this._persons.map((p) => p.gpsButton)]
      .map((b) => b?.entity)
      .filter(Boolean)
      .flatMap((id) => [id!, id!.replace(/^binary_sensor\.(.*)_high_accuracy_mode$/, 'sensor.$1_high_accuracy_update_interval')]);
    if (first || watched.some((id) => hass.states[id] !== this._prevButtonStates[id])) {
      for (const id of watched) this._prevButtonStates[id] = hass.states[id];
      this.requestUpdate();
    }
    if (!this._map || this._lock !== 'open' && this._lock !== 'off') return;
    let changed = false;
    for (const p of this._persons) {
      const st = hass.states[p.id];
      if (!st || st.last_updated === this._lastSeen[p.id]) continue;
      this._lastSeen[p.id] = st.last_updated;
      const pt = pointFromAttributes(st.attributes, Date.parse(st.last_updated));
      if (pt) {
        (this._points[p.id] ??= []).push(pt);
        changed = true;
      }
    }
    for (const p of this._persons) {
      const id = this._batteryIds[p.id];
      const st = id ? hass.states[id] : undefined;
      if (!st || st.last_updated === this._lastBattery[p.id]) continue;
      this._lastBattery[p.id] = st.last_updated;
      const level = Number(st.state);
      if (Number.isFinite(level)) {
        (this._battery[p.id] ??= []).push({ t: Date.parse(st.last_updated), level });
        changed = true;
      }
    }
    if (changed) this._scheduleRecompute();
  }

  get hass(): Hass | undefined {
    return this._hass;
  }

  getCardSize() {
    return 8;
  }

  getGridOptions() {
    return { columns: 'full', rows: 8, min_rows: 4 };
  }

  // ---------- lifecycle ----------

  connectedCallback() {
    super.connectedCallback();
    this._cleanups.push(onGoogleAuthFailure(() => this._setError(this._t.errAuth)));
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    window.clearInterval(this._idleTimer);
    window.clearInterval(this._lockoutTimer);
    this._idleTimer = undefined;
    this._cleanups.forEach((fn) => fn());
    this._cleanups = [];
    window.clearTimeout(this._recomputeTimer);
  }

  protected updated() {
    if (this._lock === 'checking' && this._hass && !this._pinBusy) this._startPinLock();
    if (this._lock !== 'open' && this._lock !== 'off') return;
    if (!this._initStarted && this._hass && this._config) {
      this._initStarted = true;
      this._init().catch((e) => this._setError(String(e?.message ?? e)));
    }
  }

  private _setError(msg: string) {
    this._error = msg;
    this._loading = false;
  }

  private async _init() {
    await loadGoogleMaps(this._config.api_key, this._t.errMapsDownload);
    this._cleanups.push(mirrorGoogleStyles(this.renderRoot as ShadowRoot));
    const { Map } = (await google.maps.importLibrary('maps')) as google.maps.MapsLibrary;
    await google.maps.importLibrary('marker');

    const el = this.renderRoot.querySelector<HTMLElement>('#map')!;
    const home = this._hass!.config;
    this._map = new Map(el, {
      mapId: this._config.map_id ?? 'DEMO_MAP_ID',
      center: home ? { lat: home.latitude, lng: home.longitude } : { lat: 0, lng: 0 },
      zoom: 13,
      colorScheme: (this._hass!.themes?.darkMode ? 'DARK' : 'LIGHT') as any,
      gestureHandling: this._config.gesture_handling ?? 'greedy',
      clickableIcons: false,
      mapTypeControl: false,
      streetViewControl: false,
      fullscreenControl: false,
    });
    this._map.addListener('click', () => (this._activeStop = undefined));
    await this._loadHistory();
  }

  private async _loadHistory() {
    if (!this._hass || (this._lock !== 'open' && this._lock !== 'off')) return;
    this._loading = true;
    this._error = undefined;
    try {
      const w = this._window();
      for (const p of this._persons) {
        const id = this._batteryEntity(p);
        if (id) this._batteryIds[p.id] = id;
      }
      const batteryIds = [...new Set(Object.values(this._batteryIds))];
      const [points, levels] = await Promise.all([
        fetchHistory(this._hass, this._persons.map((p) => p.id), new Date(w.start), new Date(w.end)),
        // without battery history, gaps can still be found from movement
        fetchLevels(this._hass, batteryIds, new Date(w.start), new Date(w.end)).catch(() => ({}) as Record<string, BatterySample[]>),
      ]);
      this._points = points;
      for (const p of this._persons) {
        this._lastSeen[p.id] = this._hass.states[p.id]?.last_updated;
        const id = this._batteryIds[p.id];
        this._battery[p.id] = id ? (levels[id] ?? []) : [];
        if (id) this._lastBattery[p.id] = this._hass.states[id]?.last_updated;
      }
      this._recompute();
      this._fit();
    } catch (e: any) {
      this._setError(this._t.errHistory(String(e?.message ?? e)));
    } finally {
      this._loading = false;
    }
  }

  /**
   * The phone's battery level sensor: from the config, or a battery sensor (in %) on the same device as
   * the tracker the person is currently using.
   */
  private _batteryEntity(p: Person): string | undefined {
    if (p.battery) return p.battery;
    const hass = this._hass!;
    const source = hass.states[p.id]?.attributes.source ?? (p.id.startsWith('device_tracker.') ? p.id : undefined);
    const device = source ? hass.entities?.[source]?.device_id : undefined;
    if (!device) return undefined;
    return Object.keys(hass.entities ?? {}).find((id) => {
      if (!id.startsWith('sensor.') || hass.entities![id].device_id !== device) return false;
      const a = hass.states[id]?.attributes;
      return a?.device_class === 'battery' && a.unit_of_measurement === '%';
    });
  }

  private _scheduleRecompute() {
    window.clearTimeout(this._recomputeTimer);
    this._recomputeTimer = window.setTimeout(() => this._recompute(), 1500);
  }

  private _defaultTuning(): Tuning {
    return {
      maxAccuracy: this._config.max_accuracy ?? 100,
      stopRadius: this._config.stop_radius ?? 75,
      stopMinutes: this._config.stop_minutes ?? 5,
      snapToRoads: !!this._config.snap_to_roads,
    };
  }

  private _snapEnabled(): boolean {
    return !!this._config.snap_to_roads && this._tuning.snapToRoads;
  }

  /** Calls OSRM through the configured Home Assistant action; answers are cached per browser. */
  private _matcher: Matcher = async (points) => {
    const opts = typeof this._config.snap_to_roads === 'object' ? this._config.snap_to_roads : {};
    const params = osrmMatchParams(points, opts.radius ?? 25);
    const key = snapKey(params.coordinates + '|' + params.timestamps + '|' + params.radiuses);
    const cached = snapCacheGet(key);
    if (cached) return cached;
    // failures are only remembered while the page is open: the OSRM map may cover them later
    if (snapFailed.has(key)) return null;
    const [domain, service] = (opts.service ?? 'rest_command.osrm_match').split('.');
    try {
      const res = await this._hass!.callWS<{ response?: { status?: number; content?: unknown } }>({
        type: 'call_service',
        domain,
        service,
        service_data: params,
        return_response: true,
      });
      let content = res?.response?.content;
      if (typeof content === 'string') content = JSON.parse(content);
      const road = osrmGeometry(content);
      // remember definitive answers (a match, or OSRM saying there is none), not transport errors
      if (road) snapCacheSet(key, road);
      else snapFailed.add(key);
      return road;
    } catch (e: any) {
      if (!this._snapWarned) console.warn('enhanced-map-card: snap_to_roads failed', e?.message ?? e);
      this._snapWarned = true;
      return null;
    }
  };

  /** Snaps the visible tracks; draws straight lines first only if that takes a while. */
  private _snapVisible() {
    if (!this._snapEnabled()) return;
    const run = ++this._snapRun;
    const persons = this._visiblePersons();
    const straightFirst = window.setTimeout(() => run === this._snapRun && this._draw(), 400);
    Promise.all(
      persons.map(async (p) => {
        const path = this._tracks[p.id]?.path;
        return [p.id, path ? await snapPath(path, this._matcher) : undefined] as const;
      }),
    ).then((done) => {
      if (run !== this._snapRun) return;
      window.clearTimeout(straightFirst);
      for (const [id, path] of done) if (path) this._display[id] = path;
      this._draw();
    });
  }

  private _setTuning(patch: Partial<Tuning> | null) {
    this._tuning = patch ? { ...this._tuning, ...patch } : this._defaultTuning();
    saveTuning(patch ? this._tuning : null);
    this._activeStop = undefined;
    this._recompute();
  }

  private _renderTuning() {
    const t = this._tuning;
    const s = this._t;
    const row = (label: string, hint: string, key: NumericTuning, min: number, max: number, step: number, unit: string) => html`
      <label>
        <span class="t-label">${label} <b>${t[key]} ${unit}</b></span>
        <input type="range" min=${min} max=${max} step=${step} .value=${String(t[key])}
          @change=${(e: Event) => this._setTuning({ [key]: Number((e.target as HTMLInputElement).value) })} />
        <span class="t-hint">${hint}</span>
      </label>`;
    return html`<div class="tuning">
      <div class="t-title">${s.mapSection}</div>
      ${row(s.stopRadius, s.stopRadiusHint, 'stopRadius', 10, 200, 5, 'm')}
      ${row(s.accuracyFilter, s.accuracyFilterHint, 'maxAccuracy', 20, 300, 10, 'm')}
      ${row(s.minStop, s.minStopHint, 'stopMinutes', 1, 30, 1, 'min')}
      ${this._config.snap_to_roads
        ? html`<label class="t-check">
              <input type="checkbox" .checked=${t.snapToRoads}
                @change=${(e: Event) => this._setTuning({ snapToRoads: (e.target as HTMLInputElement).checked })} />
              <span class="t-label">${s.snapToRoads}</span>
            </label>
            <span class="t-hint">${s.snapToRoadsHint}</span>`
        : nothing}
      <button class="t-reset" @click=${() => this._setTuning(null)}>${s.resetYaml}</button>
      ${this._renderPhoneSettings()}
    </div>`;
  }

  /** companion-app settings of the selected person's phone (sent as notification commands) */
  private _renderPhoneSettings() {
    const p = this._persons.find((x) => x.id === this._selected);
    const btn = p?.gpsButton;
    if (!p || !btn || this._isApplePhone(p)) return nothing;
    const s = this._t;
    const intervalEntity = btn.entity?.replace(/^binary_sensor\.(.*)_high_accuracy_mode$/, 'sensor.$1_high_accuracy_update_interval');
    const current = intervalEntity ? this._hass?.states[intervalEntity]?.state : undefined;
    const known = current && !['unknown', 'unavailable'].includes(current) ? Number(current) : undefined;
    const options = [10, 30, 60, 120, 180, 300];
    const sent = loadSentIntervals()[btn.action];
    // the app is slow to refresh this sensor; the last value sent wins until the phone confirms it
    const pending = sent && sent.t > (this._hass?.states[intervalEntity ?? '']?.last_updated ? Date.parse(this._hass!.states[intervalEntity!].last_updated) : 0) ? sent.sec : undefined;
    const shown = pending ?? known;
    return html`
      <div class="t-title">${s.phoneSection(this._name(p))}</div>
      <div class="t-label">${s.phoneInterval} <b>${shown !== undefined ? `${shown} s` : '?'}</b>
        ${pending !== undefined && pending !== known ? html`<span class="t-hint">${s.phonePending(String(known ?? '?'))}</span>` : nothing}
      </div>
      <div class="t-chips">
        ${options.map(
          (sec) => html`<button aria-pressed=${String(shown === sec)} ?disabled=${this._phoneBusy}
            @click=${() => this._setPhoneInterval(btn.action, sec)}>${sec < 60 ? `${sec}s` : `${sec / 60}min`}</button>`,
        )}
      </div>
      <span class="t-hint">
        ${this._phoneMsg ?? s.phoneHint}
      </span>
      <span class="t-hint">${s.phoneMinAccuracy}</span>
    `;
  }

  private async _setPhoneInterval(notify: string, seconds: number) {
    const [domain, service] = notify.split('.');
    this._phoneBusy = true;
    this._phoneMsg = this._t.phoneSending;
    try {
      await this._hass!.callService(domain, service, {
        message: 'command_high_accuracy_mode',
        data: { command: 'high_accuracy_set_update_interval', high_accuracy_update_interval: seconds },
      });
      // ask the app to resend its sensors so the new value shows up here
      await this._hass!.callService(domain, service, { message: 'command_update_sensors' });
      saveSentInterval(notify, seconds);
      this._phoneMsg = this._t.phoneSent(seconds);
    } catch (e: any) {
      this._phoneMsg = this._t.phoneFailed(String(e?.message ?? e));
    } finally {
      this._phoneBusy = false;
    }
  }

  private _recompute() {
    const w = this._window();
    const now = Date.now();
    const opts = { ...this._tuning, now: Math.min(now, w.end) };
    const past = isPastRange(this._range, now);
    const tracks: Record<string, Track> = {};
    const gaps: Record<string, SignalGap[]> = {};
    const inWindow = <T extends { t: number }>(x: T) => x.t >= w.start && x.t <= w.end;
    for (const p of this._persons) {
      const raw = (this._points[p.id] ?? []).filter(inWindow);
      gaps[p.id] = findGaps(raw, (this._battery[p.id] ?? []).filter(inWindow), { now: opts.now, live: !past });
      const track = buildTrack(raw, opts);
      // in a window that already ended, the last stop is not "until now"
      if (past) track.stops.forEach((s) => (s.ongoing = false));
      else {
        // the person is somewhere else now: the last stop is over even if the newer points were filtered out
        const last = track.stops.at(-1);
        const st = this._hass?.states[p.id];
        const raw = st ? pointFromAttributes(st.attributes, Date.parse(st.last_updated)) : null;
        if (last?.ongoing && !currentPosition(track, raw, this._tuning).stop) last.ongoing = false;
      }
      tracks[p.id] = track;
    }
    this._gaps = gaps;
    this._tracks = tracks;
    this._display = {};
    if (this._snapEnabled()) this._snapVisible();
    else this._draw();
  }

  // ---------- map drawing ----------

  private _visiblePersons(): Person[] {
    return this._selected === ALL ? this._persons : this._persons.filter((p) => p.id === this._selected);
  }

  private _draw() {
    const map = this._map;
    if (!map) return;
    this._clearOverlays();

    const single = this._selected !== ALL;
    for (const person of this._visiblePersons()) {
      const track = this._tracks[person.id];
      if (!track) continue;
      this._drawPath(this._display[person.id] ?? track.path, person.color, single);
      if (single) track.stops.forEach((s, i) => !s.ongoing && this._drawStop(s, i, person.color));
      if (single) this._gaps[person.id]?.forEach((g) => !g.ongoing && this._drawGap(g));
    }
    this._drawPersons();
  }

  /** removes the lines and stop/gap markers (not the people) */
  private _clearOverlays() {
    this._lines.forEach((l) => l.setMap(null));
    this._stopMarkers.forEach((m) => (m.map = null));
    this._gapMarkers.forEach((m) => (m.map = null));
    this._lines = [];
    this._stopMarkers = [];
    this._gapMarkers = [];
  }

  private _drawPath(path: RawPoint[], color: string, emphasized: boolean) {
    if (path.length < 2) return;
    const map = this._map!;
    const weight = emphasized ? 5 : 3;

    // dark casing so the line stands out on the map
    this._lines.push(
      new google.maps.Polyline({ map, path, strokeColor: '#000', strokeOpacity: 0.25, strokeWeight: weight + 3, clickable: false, zIndex: 1 }),
    );

    const t0 = path[0].t;
    const span = Math.max(1, path[path.length - 1].t - t0);
    const bucketOf = (p: RawPoint) => Math.min(FADE_STEPS - 1, Math.floor(((p.t - t0) / span) * FADE_STEPS));
    let chunk: RawPoint[] = [path[0]];
    let bucket = bucketOf(path[0]);
    const flush = () => {
      if (chunk.length < 2) return;
      const opacity = 0.3 + 0.7 * ((bucket + 1) / FADE_STEPS);
      this._lines.push(
        new google.maps.Polyline({
          map,
          path: chunk,
          strokeColor: color,
          strokeOpacity: opacity * (emphasized ? 1 : 0.8),
          strokeWeight: weight,
          clickable: false,
          zIndex: 2,
          icons: emphasized
            ? [{ icon: { path: google.maps.SymbolPath.FORWARD_OPEN_ARROW, scale: 2, strokeColor: '#fff', strokeOpacity: opacity, strokeWeight: 2 }, offset: '60px', repeat: '140px' }]
            : undefined,
        }),
      );
    };
    for (let i = 1; i < path.length; i++) {
      chunk.push(path[i]);
      const b = bucketOf(path[i]);
      if (b !== bucket) {
        flush();
        chunk = [path[i]];
        bucket = b;
      }
    }
    flush();
  }

  private _drawStop(stop: Stop, index: number, color: string) {
    const el = document.createElement('div');
    el.className = 'stop-marker' + (index === this._activeStop ? ' active' : '');
    el.style.setProperty('--c', color);
    el.textContent = formatDuration(stop.end - stop.start);
    const marker = new google.maps.marker.AdvancedMarkerElement({
      map: this._map!,
      position: stop,
      content: el,
      title: this._zoneAt(stop)?.name ?? this._t.stop,
      zIndex: 10,
    });
    marker.addListener('click', () => this._focusStop(index, false));
    this._stopMarkers.push(marker);
  }

  /** where the phone went quiet: an icon and how long it stayed silent */
  private _drawGap(gap: SignalGap) {
    const el = document.createElement('div');
    el.className = 'gap-marker';
    const icon = document.createElement('ha-icon');
    icon.setAttribute('icon', gapIcon(gap));
    el.append(icon, formatDuration(gap.end - gap.start));
    const marker = new google.maps.marker.AdvancedMarkerElement({
      map: this._map!,
      position: gap,
      content: el,
      title: this._gapText(gap),
      zIndex: 11,
    });
    this._gapMarkers.push(marker);
  }

  private _gapText(gap: SignalGap): string {
    const t = this._t;
    return gap.reason === 'battery' ? t.gapBattery : t.gapOffline;
  }

  private _focusGap(gap: SignalGap) {
    this._activeStop = undefined;
    this._stopMarkers.forEach((m) => (m.content as HTMLElement).classList.remove('active'));
    if (!this._map) return;
    this._map.panTo(gap);
    if ((this._map.getZoom() ?? 0) < 15) this._map.setZoom(16);
  }

  private _drawPersons() {
    const map = this._map!;
    for (const person of this._persons) {
      const { pos, stop } = this._currentPosition(person.id);
      let marker = this._personMarkers.get(person.id);
      if (!pos) {
        if (marker) marker.map = null;
        continue;
      }
      if (!marker) {
        marker = new google.maps.marker.AdvancedMarkerElement({ map, zIndex: 20 });
        marker.addListener('click', () => this._select(person.id));
        this._personMarkers.set(person.id, marker);
      }
      const dim = this._selected !== ALL && this._selected !== person.id;
      marker.content = this._personBadge(person, dim, stop, this._gaps[person.id]?.find((g) => g.ongoing));
      marker.position = pos;
      marker.title = this._name(person);
      marker.map = map;
    }
  }

  /**
   * Where to show the person. HA's raw position may come from the network (poor accuracy) and land far
   * from the computed stop, so: ongoing stop > last good point > raw position.
   */
  private _currentPosition(id: string): { pos: { lat: number; lng: number } | null; stop?: Stop } {
    const st = this._hass?.states[id];
    const raw = st ? pointFromAttributes(st.attributes, 0) : null;
    const track = this._tracks[id];
    // a past window shows where the person was when it ended, not where they are now
    if (isPastRange(this._range, Date.now())) {
      const end = track?.path.at(-1);
      return { pos: end ? { lat: end.lat, lng: end.lng } : null };
    }
    if (!track) return { pos: raw };
    return currentPosition(track, raw, this._tuning);
  }

  private _personBadge(person: Person, dim: boolean, stop?: Stop, gap?: SignalGap): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'person-wrap' + (dim ? ' dim' : '');
    wrap.style.setProperty('--c', person.color);
    const el = document.createElement('div');
    el.className = 'person-marker';
    wrap.appendChild(el);
    if (gap) {
      const pill = document.createElement('div');
      pill.className = 'person-stop silent';
      const icon = document.createElement('ha-icon');
      icon.setAttribute('icon', gapIcon(gap));
      pill.append(icon, formatDuration(gap.end - gap.start));
      pill.title = `${this._gapText(gap)} · ${this._t.since(this._formatTime(gap.start))}`;
      wrap.appendChild(pill);
    } else if (stop) {
      const pill = document.createElement('div');
      pill.className = 'person-stop';
      pill.textContent = formatDuration(stop.end - stop.start);
      pill.title = this._t.stoppedSince(this._formatTime(stop.start));
      wrap.appendChild(pill);
    }
    const pic = this._hass?.states[person.id]?.attributes.entity_picture;
    if (pic) {
      const img = document.createElement('img');
      img.src = pic;
      img.alt = '';
      el.appendChild(img);
    } else {
      el.textContent = this._name(person).charAt(0).toUpperCase();
    }
    return wrap;
  }

  private _fit() {
    const map = this._map;
    if (!map) return;
    const bounds = new google.maps.LatLngBounds();
    let n = 0;
    for (const person of this._visiblePersons()) {
      for (const pt of this._tracks[person.id]?.path ?? []) {
        bounds.extend(pt);
        n++;
      }
      const { pos } = this._currentPosition(person.id);
      if (pos) {
        bounds.extend(pos);
        n++;
      }
    }
    if (n === 0) return;
    const ne = bounds.getNorthEast().toJSON();
    const sw = bounds.getSouthWest().toJSON();
    // everything in one place (e.g. home all day): fitBounds would zoom all the way in
    if (distance(ne, sw) < 300) {
      map.setCenter(bounds.getCenter());
      map.setZoom(16);
    } else {
      map.fitBounds(bounds, 48);
    }
  }

  // ---------- interaction ----------

  private _select(id: string) {
    if (this._selected === id) return;
    this._selected = id;
    this._activeStop = undefined;
    this._phoneMsg = undefined;
    this._draw();
    this._fit();
    if (this._visiblePersons().some((p) => !this._display[p.id])) this._snapVisible();
  }

  /**
   * High-accuracy mode is an Android companion-app feature: the iOS app ignores the command.
   * The phone is found through the device of the button's sensor or of the person's trackers.
   */
  private _isApplePhone(p: Person): boolean {
    const trackers: string[] = this._hass?.states[p.id]?.attributes.device_trackers ?? [];
    return isApplePhone(this._hass, [p.gpsButton?.entity, p.id, ...trackers]);
  }

  private _toggleTimeline() {
    const center = this._map?.getCenter();
    this._timelineHidden = !this._timelineHidden;
    saveTimelineHidden(this._timelineHidden);
    // the map changes size; keep looking at the same place
    this.updateComplete.then(() => center && this._map?.setCenter(center));
  }

  private _selectedGpsButton(): ToolbarButton | undefined {
    const p = this._persons.find((x) => x.id === this._selected);
    if (!p?.gpsButton || this._isApplePhone(p)) return undefined;
    return { ...p.gpsButton, name: this._t.gpsButton(this._name(p)) };
  }

  private _buttonState(b: ToolbarButton): 'on' | 'off' | 'unknown' | undefined {
    // toggle without a state entity: unknown state, tapping turns it on
    if (!b.entity) return b.data_on ? 'unknown' : undefined;
    const st = this._hass?.states[b.entity]?.state;
    return st === 'on' ? 'on' : st === 'off' ? 'off' : 'unknown';
  }

  private _renderButton(b: ToolbarButton) {
    const state = this._buttonState(b);
    const label = b.name ?? b.action;
    const t = this._t;
    const title =
      state === 'on' ? t.buttonOn(label)
      : state === 'off' ? t.buttonOff(label)
      : state === 'unknown' ? t.buttonUnknown(label)
      : label;
    const icon = state === 'off' && b.icon_off ? b.icon_off : b.icon;
    return html`<button class="icon-btn ${state ? `toggle ${state}` : ''}" title=${title} aria-label=${title}
      aria-pressed=${state ? String(state === 'on') : nothing} @click=${(e: Event) => this._runButton(b, e)}>
      <ha-icon icon=${icon}></ha-icon>
    </button>`;
  }

  private async _runButton(b: ToolbarButton, e: Event) {
    const btn = e.currentTarget as HTMLElement;
    const [domain, service] = b.action.split('.');
    const state = this._buttonState(b);
    const data = state === undefined ? b.data : state === 'on' ? b.data_off : b.data_on;
    btn.classList.add('busy');
    try {
      await this._hass?.callService(domain, service, data);
      btn.classList.add('ok');
      setTimeout(() => btn.classList.remove('ok'), 1200);
    } catch (err: any) {
      this._error = this._t.actionFailed(b.action, String(err?.message ?? err));
    } finally {
      btn.classList.remove('busy');
    }
  }

  /** the time span on screen: the custom window, or the last `_hours` hours */
  private _window(): TimeRange {
    const now = Date.now();
    return this._range ? currentRange(this._range, now) : { start: now - this._hours * 3600_000, end: now };
  }

  private _rangeText(r: TimeRange): string {
    return `${this._formatTime(r.start)} – ${r.live ? this._t.now : this._formatTime(r.end)}`;
  }

  private _openRange() {
    this._showRange = !this._showRange;
    if (!this._showRange) return;
    this._showTuning = false;
    const w = this._window();
    this._rangeDraft = { start: toInputValue(w.start), end: toInputValue(w.end) };
  }

  private _applyRange(range: TimeRange | undefined) {
    if (range && !isValidRange(range, Date.now())) {
      this._rangeDraft = { ...this._rangeDraft, invalid: true };
      return;
    }
    this._range = range;
    this._showRange = false;
    this._activeStop = undefined;
    this._loadHistory();
  }

  private _renderRange() {
    const t = this._t;
    const d = this._rangeDraft;
    const now = Date.now();
    const set = (key: 'start' | 'end') => (e: Event) =>
      (this._rangeDraft = { ...this._rangeDraft, [key]: (e.target as HTMLInputElement).value, invalid: false });
    return html`<div class="tuning range">
      <div class="t-title">${t.rangeTitle}</div>
      <div class="t-chips">
        <button @click=${() => this._applyRange(dayRange(0, now))}>${t.today}</button>
        <button @click=${() => this._applyRange(dayRange(1, now))}>${t.yesterday}</button>
      </div>
      <label>
        <span class="t-label">${t.rangeFrom}</span>
        <input type="datetime-local" .value=${d.start} max=${toInputValue(now)} @change=${set('start')} />
      </label>
      <label>
        <span class="t-label">${t.rangeTo}</span>
        <input type="datetime-local" .value=${d.end} @change=${set('end')} />
      </label>
      ${d.invalid ? html`<span class="t-hint error">${t.rangeInvalid(MAX_RANGE_DAYS)}</span>` : nothing}
      <div class="t-actions">
        <button class="t-reset primary" @click=${() => this._applyRange({ start: fromInputValue(d.start), end: fromInputValue(d.end) })}>
          ${t.rangeApply}
        </button>
        ${this._range ? html`<button class="t-reset" @click=${() => this._applyRange(undefined)}>${t.rangeClear}</button>` : nothing}
      </div>
    </div>`;
  }

  private _setHours(hours: number) {
    if (this._hours === hours && !this._range) return;
    this._range = undefined;
    this._showRange = false;
    this._hours = hours;
    this._activeStop = undefined;
    this._loadHistory();
  }

  private _focusStop(index: number, pan = true) {
    this._activeStop = index;
    const stop = this._tracks[this._selected]?.stops[index];
    if (stop && pan && this._map) {
      this._map.panTo(stop);
      if ((this._map.getZoom() ?? 0) < 15) this._map.setZoom(16);
    }
    this._stopMarkers.forEach((m, i) => (m.content as HTMLElement).classList.toggle('active', i === index));
    this.updateComplete.then(() =>
      this.renderRoot.querySelector('.timeline li.active')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }),
    );
  }

  // ---------- PIN lock ----------

  private _pinTimeout(): number {
    const c = this._config.pin_lock;
    return (typeof c === 'object' && c.timeout_minutes ? c.timeout_minutes : 15) * 60_000;
  }

  private async _readPin(): Promise<PinRecord | undefined> {
    const res = await this._hass!.callWS<{ value: unknown }>({ type: 'frontend/get_user_data', key: PIN_USER_DATA_KEY });
    return asRecord(res?.value);
  }

  private async _writePin(rec: PinRecord) {
    this._pinRecord = rec;
    await this._hass!.callWS({ type: 'frontend/set_user_data', key: PIN_USER_DATA_KEY, value: rec });
  }

  private async _startPinLock() {
    this._pinBusy = true;
    try {
      this._pinRecord = await this._readPin();
      // opened recently in this tab (e.g. switching dashboards): no need to ask again
      const last = Number(sessionStorage.getItem(UNLOCK_KEY));
      if (this._pinRecord && last && Date.now() - last < this._pinTimeout()) this._open();
      else this._lock = this._pinRecord ? 'locked' : 'create';
    } catch (e: any) {
      this._lock = 'locked';
      this._pinMsg = this._t.pinError(String(e?.message ?? e));
    } finally {
      this._pinBusy = false;
    }
  }

  private _open() {
    this._lock = 'open';
    this._pinMsg = undefined;
    this._pinFirst = undefined;
    this._touch();
    window.clearInterval(this._idleTimer);
    this._idleTimer = window.setInterval(() => this._checkIdle(), 15_000);
    // the map was already set up before an earlier lock: just load the data again
    if (this._map) this._loadHistory();
  }

  /** any use of the card counts as activity */
  private _touch = () => {
    if (this._lock !== 'open') return;
    this._lastActivity = Date.now();
    try {
      sessionStorage.setItem(UNLOCK_KEY, String(this._lastActivity));
    } catch {
      /* no storage */
    }
  };

  private _checkIdle() {
    if (this._lock === 'open' && Date.now() - this._lastActivity >= this._pinTimeout()) this._lockNow();
  }

  /** locks and drops everything shown, so nothing is left on the map or in the timeline */
  private _lockNow() {
    if (!this._config.pin_lock) return;
    window.clearInterval(this._idleTimer);
    try {
      sessionStorage.removeItem(UNLOCK_KEY);
    } catch {
      /* no storage */
    }
    this._lock = this._pinRecord ? 'locked' : 'create';
    this._pinMsg = undefined;
    this._showTuning = false;
    this._showRange = false;
    this._activeStop = undefined;
    this._points = {};
    this._battery = {};
    this._gaps = {};
    this._display = {};
    this._tracks = {};
    this._snapRun++;
    // locking must not fail halfway because of the map
    try {
      this._clearOverlays();
      this._personMarkers.forEach((m) => (m.map = null));
    } catch {
      /* the lock screen covers the map anyway */
    }
  }

  private _remaining(): number {
    return Math.max(0, (this._pinRecord?.until ?? 0) - Date.now());
  }

  /** while locked out, refresh the countdown every second */
  private _watchLockout() {
    window.clearInterval(this._lockoutTimer);
    this._lockoutTimer = window.setInterval(() => {
      if (this._remaining() > 0) return this.requestUpdate();
      window.clearInterval(this._lockoutTimer);
      this._pinMsg = undefined;
    }, 1000);
  }

  private async _submitPin(e: Event) {
    e.preventDefault();
    const input = this.renderRoot.querySelector<HTMLInputElement>('.lock input');
    const pin = input?.value ?? '';
    if (!input || this._pinBusy || !isPinFormat(pin)) return;
    input.value = '';
    const t = this._t;
    this._pinBusy = true;
    try {
      if (this._lock === 'create') {
        if (isWeakPin(pin)) this._pinMsg = t.pinWeak;
        else {
          this._pinFirst = pin;
          this._lock = 'confirm';
          this._pinMsg = undefined;
        }
      } else if (this._lock === 'confirm') {
        if (pin !== this._pinFirst) {
          this._lock = 'create';
          this._pinFirst = undefined;
          this._pinMsg = t.pinMismatch;
        } else {
          await this._writePin(await createRecord(pin));
          this._open();
        }
      } else if (this._lock === 'locked') {
        // read again: another device may have counted failures meanwhile
        const rec = (await this._readPin()) ?? this._pinRecord;
        if (!rec) {
          this._lock = 'create';
          return;
        }
        this._pinRecord = rec;
        if (this._remaining() > 0) return;
        if (await checkPin(rec, pin)) {
          if (rec.fails) await this._writePin(withSuccess(rec));
          this._open();
        } else {
          const failed = withFailure(rec, Date.now());
          await this._writePin(failed);
          const left = MAX_TRIES - (failed.fails ?? 0);
          this._pinMsg = left > 0 ? t.pinWrong(left) : undefined;
          if (this._remaining() > 0) this._watchLockout();
        }
      }
    } catch (err: any) {
      this._pinMsg = t.pinError(String(err?.message ?? err));
    } finally {
      this._pinBusy = false;
      this.updateComplete.then(() => this.renderRoot.querySelector<HTMLInputElement>('.lock input')?.focus());
    }
  }

  private _renderLock() {
    const t = this._t;
    const wait = this._lock === 'locked' ? this._remaining() : 0;
    const title =
      this._lock === 'create' ? t.pinCreate : this._lock === 'confirm' ? t.pinConfirm : this._lock === 'checking' ? t.loading : t.pinEnter;
    const msg = wait > 0 ? t.pinLockedOut(Math.ceil(wait / 1000)) : this._pinMsg;
    return html`<form class="lock" @submit=${(e: Event) => this._submitPin(e)}>
      <ha-icon icon=${this._lock === 'create' || this._lock === 'confirm' ? 'mdi:lock-plus' : 'mdi:lock'}></ha-icon>
      <div class="lock-title">${title}</div>
      ${this._lock === 'checking'
        ? nothing
        : html`<input type="password" inputmode="numeric" pattern="[0-9]*" autocomplete="off" maxlength=${PIN_LENGTH}
              aria-label=${title} ?disabled=${wait > 0 || this._pinBusy} autofocus
              @input=${(e: Event) => {
                const el = e.target as HTMLInputElement;
                el.value = el.value.replace(/\D/g, '').slice(0, PIN_LENGTH);
                if (el.value.length === PIN_LENGTH) this._submitPin(e);
              }} />
            <button type="submit" ?disabled=${wait > 0 || this._pinBusy}>${this._lock === 'locked' ? t.pinUnlock : t.pinNext}</button>`}
      ${msg ? html`<div class="lock-msg">${msg}</div>` : nothing}
    </form>`;
  }

  // ---------- helpers ----------

  /** UI strings in the user's HA language (falls back to the browser language) */
  private get _t(): Strings {
    return strings(this._hass?.locale?.language ?? this._hass?.language ?? navigator.language);
  }

  private _name(p: Person): string {
    return p.name || this._hass?.states[p.id]?.attributes.friendly_name || p.id;
  }

  private _zoneAt(pos: { lat: number; lng: number }): ZoneInfo | undefined {
    const states = this._hass?.states ?? {};
    let best: { z: ZoneInfo; d: number } | undefined;
    for (const id in states) {
      if (!id.startsWith('zone.')) continue;
      const a = states[id].attributes;
      if (a.latitude == null || a.passive) continue;
      const d = distance(pos, { lat: a.latitude, lng: a.longitude });
      if (d <= (a.radius ?? 100) + 30 && (!best || d < best.d)) {
        best = { z: { name: a.friendly_name ?? id, icon: a.icon ?? (id === 'zone.home' ? 'mdi:home' : 'mdi:map-marker-radius') }, d };
      }
    }
    return best?.z;
  }

  private _formatTime(t: number): string {
    const lang = this._hass?.locale?.language ?? this._hass?.language ?? navigator.language;
    const d = new Date(t);
    const today = new Date().toDateString() === d.toDateString();
    const thisWeek = Date.now() - t < 6 * 86_400_000;
    const opts: Intl.DateTimeFormatOptions = today
      ? { hour: '2-digit', minute: '2-digit' }
      : thisWeek
        ? { weekday: 'short', hour: '2-digit', minute: '2-digit' }
        : { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' };
    return new Intl.DateTimeFormat(lang, opts).format(d);
  }

  // ---------- render ----------

  render() {
    if (!this._config) return nothing;
    const height = this._config.height ?? (this.isPanel || this.layout === 'panel' ? '100%' : '450px');
    // A percentage only works when the parent has a fixed height, which HA's panel view does not give.
    // Without a cap, a long timeline stretches the card past the screen and the map frames trips out of
    // view, so a percentage height is also capped at the visible area below the HA header.
    const maxHeight = height.endsWith('%') ? 'calc(100dvh - var(--header-height, 56px))' : 'none';
    const single = this._selected !== ALL;
    const t = this._t;
    const locked = this._lock !== 'open' && this._lock !== 'off';
    return html`
      <ha-card style="--emc-height:${height};--emc-max-height:${maxHeight}"
        @pointerdown=${this._touch} @keydown=${this._touch} @wheel=${this._touch}>
        <div class="toolbar" ?inert=${locked}>
          <div class="chips" role="group" aria-label=${t.people}>
            ${this._persons.map(
              (p) => html`<button class="chip" style="--c:${p.color}" aria-pressed=${this._selected === p.id} @click=${() => this._select(p.id)}>
                <span class="dot"></span>${this._name(p)}
              </button>`,
            )}
            ${this._persons.length > 1
              ? html`<button class="chip" aria-pressed=${!single} @click=${() => this._select(ALL)}>${t.all}</button>`
              : nothing}
          </div>
          ${(this._config.buttons ?? []).map((b) => this._renderButton(b))}
          ${this._selectedGpsButton() ? this._renderButton(this._selectedGpsButton()!) : nothing}
          ${single
            ? html`<button class="icon-btn" title=${this._timelineHidden ? t.showStops : t.hideStops}
                aria-label=${this._timelineHidden ? t.showStops : t.hideStops} aria-pressed=${!this._timelineHidden}
                @click=${() => this._toggleTimeline()}>
                <ha-icon icon=${this._timelineHidden ? 'mdi:format-list-bulleted' : 'mdi:map-legend'}></ha-icon>
              </button>`
            : nothing}
          <button class="icon-btn" title=${t.tuningTitle} aria-pressed=${!!this._showTuning}
            @click=${() => ((this._showTuning = !this._showTuning), (this._showRange = false))}>
            <ha-icon icon="mdi:tune-variant"></ha-icon>
          </button>
          <button class="icon-btn ${this._range ? 'active-range' : ''}"
            title=${this._range ? t.rangeActive(this._rangeText(this._range)) : t.rangeTitle}
            aria-pressed=${!!this._range || !!this._showRange} @click=${() => this._openRange()}>
            <ha-icon icon="mdi:calendar-clock"></ha-icon>
          </button>
          ${this._config.pin_lock
            ? html`<button class="icon-btn" title=${t.pinLockNow} aria-label=${t.pinLockNow} @click=${() => this._lockNow()}>
                <ha-icon icon="mdi:lock-outline"></ha-icon>
              </button>`
            : nothing}
          <div class="periods" role="group" aria-label=${t.period}>
            ${PERIODS.map(
              (p) => html`<button aria-pressed=${!this._range && this._hours === p.hours} @click=${() => this._setHours(p.hours)}>${p.label}</button>`,
            )}
          </div>
        </div>
        <div class="body" ?inert=${locked}>
          <div class="map-wrap">
            <div id="map"></div>
            ${this._showTuning ? this._renderTuning() : nothing}
            ${this._showRange ? this._renderRange() : nothing}
            ${this._range && !this._showRange
              ? html`<div class="range-badge" @click=${() => this._openRange()}>
                  <ha-icon icon="mdi:calendar-clock"></ha-icon>${this._rangeText(this._range)}
                </div>`
              : nothing}
            ${this._loading ? html`<div class="banner">${t.loading}</div>` : nothing}
            ${this._error ? html`<div class="banner error">${this._error}</div>` : nothing}
          </div>
          ${single && !this._timelineHidden && !locked ? this._renderTimeline() : nothing}
        </div>
        ${locked ? this._renderLock() : nothing}
      </ha-card>
    `;
  }

  private _renderTimeline() {
    const track = this._tracks[this._selected];
    const stops = track?.stops ?? [];
    const gaps = this._gaps[this._selected] ?? [];
    type Item = { kind: 'stop'; s: Stop; i: number; at: number } | { kind: 'gap'; g: SignalGap; at: number };
    const items: Item[] = [
      ...stops.map((s, i) => ({ kind: 'stop' as const, s, i, at: s.start })),
      ...gaps.map((g) => ({ kind: 'gap' as const, g, at: g.start })),
    ].sort((a, b) => b.at - a.at);
    const silent = gaps.some((g) => g.ongoing);
    const moving =
      track && track.path.length > 0 && !stops.at(-1)?.ongoing && !silent && !isPastRange(this._range, Date.now());
    const t = this._t;
    return html`
      <aside class="timeline">
        <ol>
          ${moving ? html`<li class="moving"><ha-icon icon="mdi:navigation-variant"></ha-icon><div><div class="place">${t.moving}</div></div></li>` : nothing}
          ${items.map((item) => {
            if (item.kind === 'gap') return this._renderGapItem(item.g);
            const { s, i } = item;
            const zone = this._zoneAt(s);
            return html`<li class=${i === this._activeStop ? 'active' : ''} @click=${() => this._focusStop(i)}>
              <ha-icon icon=${zone?.icon ?? 'mdi:map-marker'}></ha-icon>
              <div>
                <div class="place">${zone?.name ?? t.stop}</div>
                <div class="when">
                  ${this._formatTime(s.start)} – ${s.ongoing ? t.now : this._formatTime(s.end)} · ${formatDuration(s.end - s.start)}
                </div>
              </div>
            </li>`;
          })}
          ${!this._loading && items.length === 0 && !moving ? html`<li class="empty">${t.noData}</li>` : nothing}
        </ol>
      </aside>
    `;
  }

  private _renderGapItem(g: SignalGap) {
    const t = this._t;
    const battery = g.battery !== undefined ? ` · ${t.batteryAt(g.battery)}` : '';
    return html`<li class="gap" @click=${() => this._focusGap(g)}>
      <ha-icon icon=${gapIcon(g)}></ha-icon>
      <div>
        <div class="place">${this._gapText(g)}</div>
        <div class="when">
          ${this._formatTime(g.start)} – ${g.ongoing ? t.now : this._formatTime(g.end)} · ${formatDuration(g.end - g.start)}${battery}
        </div>
      </div>
    </li>`;
  }

  static styles = css`
    :host {
      display: block;
      height: 100%;
    }
    ha-card {
      position: relative;
      height: var(--emc-height);
      max-height: var(--emc-max-height, none);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      container-type: inline-size;
    }
    .toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      padding: 8px 12px;
      border-bottom: 1px solid var(--divider-color);
    }
    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      flex: 1;
    }
    button {
      font: inherit;
      font-size: 13px;
      color: var(--primary-text-color);
      background: none;
      cursor: pointer;
    }
    .chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 12px;
      border: 1px solid var(--divider-color);
      border-radius: 16px;
    }
    .chip[aria-pressed='true'] {
      border-color: var(--c, var(--primary-color));
      background: color-mix(in srgb, var(--c, var(--primary-color)) 22%, transparent);
    }
    .dot {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      background: var(--c);
    }
    .periods {
      display: flex;
      border: 1px solid var(--divider-color);
      border-radius: 16px;
      overflow: hidden;
    }
    .periods button {
      border: none;
      padding: 4px 10px;
    }
    .periods button[aria-pressed='true'] {
      background: var(--primary-color);
      color: var(--text-primary-color, #fff);
    }
    .body {
      flex: 1;
      display: flex;
      min-height: 0;
    }
    .map-wrap {
      flex: 1;
      position: relative;
      min-width: 0;
      min-height: 240px;
    }
    #map {
      position: absolute;
      inset: 0;
    }
    .icon-btn {
      border: 1px solid var(--divider-color);
      border-radius: 50%;
      width: 30px;
      height: 30px;
      display: grid;
      place-items: center;
      padding: 0;
      --mdc-icon-size: 18px;
    }
    .icon-btn.toggle.on {
      background: var(--success-color, #43a047);
      border-color: var(--success-color, #43a047);
      color: #fff;
    }
    .icon-btn.toggle.off {
      color: var(--secondary-text-color);
    }
    .icon-btn.toggle.unknown {
      border-style: dashed;
    }
    .icon-btn.busy {
      opacity: 0.5;
    }
    .icon-btn.ok {
      border-color: var(--success-color, #43a047);
      color: var(--success-color, #43a047);
    }
    .icon-btn:not(.toggle)[aria-pressed='true'] {
      background: var(--primary-color);
      color: var(--text-primary-color, #fff);
    }
    .tuning {
      position: absolute;
      top: 10px;
      right: 10px;
      z-index: 2;
      width: 260px;
      padding: 12px;
      border-radius: 12px;
      background: var(--card-background-color);
      color: var(--primary-text-color);
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);
      display: flex;
      flex-direction: column;
      gap: 12px;
      font-size: 13px;
    }
    .tuning label {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .tuning input {
      width: 100%;
      accent-color: var(--primary-color);
    }
    .t-hint {
      font-size: 11px;
      color: var(--secondary-text-color);
    }
    .t-title {
      font-weight: 600;
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--secondary-text-color);
      border-top: 1px solid var(--divider-color);
      padding-top: 10px;
    }
    .t-title:first-child {
      border-top: none;
      padding-top: 0;
    }
    .t-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
    }
    .t-chips button {
      border: 1px solid var(--divider-color);
      border-radius: 12px;
      padding: 2px 8px;
      font-size: 12px;
    }
    .t-chips button[aria-pressed='true'] {
      background: var(--primary-color);
      border-color: var(--primary-color);
      color: var(--text-primary-color, #fff);
    }
    .tuning {
      max-height: calc(100% - 20px);
      overflow-y: auto;
    }
    .t-check {
      display: flex;
      align-items: center;
      gap: 8px;
      cursor: pointer;
    }
    .t-check input {
      width: auto;
      margin: 0;
    }
    .tuning input[type='datetime-local'] {
      font: inherit;
      color: var(--primary-text-color);
      background: var(--secondary-background-color, transparent);
      border: 1px solid var(--divider-color);
      border-radius: 8px;
      padding: 4px 6px;
      color-scheme: light dark;
    }
    .t-actions {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }
    .t-reset.primary {
      background: var(--primary-color);
      border-color: var(--primary-color);
      color: var(--text-primary-color, #fff);
    }
    .t-hint.error {
      color: var(--error-color, #db4437);
    }
    .range-badge {
      position: absolute;
      left: 50%;
      bottom: 24px;
      transform: translateX(-50%);
      z-index: 1;
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 4px 12px;
      border-radius: 16px;
      background: var(--card-background-color);
      color: var(--primary-text-color);
      box-shadow: 0 2px 6px rgba(0, 0, 0, 0.35);
      font-size: 12px;
      cursor: pointer;
      white-space: nowrap;
      --mdc-icon-size: 16px;
    }
    .icon-btn.active-range[aria-pressed='true'] {
      background: var(--accent-color, var(--primary-color));
    }
    .t-reset {
      align-self: flex-start;
      border: 1px solid var(--divider-color);
      border-radius: 16px;
      padding: 4px 10px;
      font-size: 12px;
    }
    .lock {
      position: absolute;
      inset: 0;
      z-index: 5;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 12px;
      padding: 16px;
      background: var(--card-background-color, var(--ha-card-background, #fff));
      color: var(--primary-text-color);
      border-radius: inherit;
    }
    .lock ha-icon {
      --mdc-icon-size: 40px;
      color: var(--primary-color);
    }
    .lock-title {
      font-size: 16px;
      text-align: center;
    }
    .lock input {
      width: 10ch;
      padding: 8px 12px;
      font-size: 24px;
      letter-spacing: 0.4em;
      text-align: center;
      border: 1px solid var(--divider-color);
      border-radius: 8px;
      background: var(--secondary-background-color);
      color: var(--primary-text-color);
    }
    .lock button {
      border: none;
      border-radius: 16px;
      padding: 6px 18px;
      background: var(--primary-color);
      color: var(--text-primary-color, #fff);
      cursor: pointer;
    }
    .lock button:disabled {
      opacity: 0.5;
      cursor: default;
    }
    .lock-msg {
      font-size: 13px;
      color: var(--error-color, #db4437);
      text-align: center;
    }
    .banner {
      position: absolute;
      top: 10px;
      left: 50%;
      transform: translateX(-50%);
      padding: 6px 12px;
      border-radius: 8px;
      background: var(--card-background-color);
      color: var(--primary-text-color);
      box-shadow: 0 2px 6px rgba(0, 0, 0, 0.3);
      font-size: 13px;
      max-width: 80%;
    }
    .banner.error {
      background: var(--error-color, #db4437);
      color: #fff;
    }
    .timeline {
      width: 260px;
      overflow-y: auto;
      border-left: 1px solid var(--divider-color);
    }
    @container (max-width: 640px) {
      .body {
        flex-direction: column;
      }
      .timeline {
        width: auto;
        max-height: 40%;
        border-left: none;
        border-top: 1px solid var(--divider-color);
      }
    }
    .timeline ol {
      list-style: none;
      margin: 0;
      padding: 4px 0;
    }
    .timeline li {
      display: flex;
      gap: 12px;
      align-items: center;
      padding: 8px 12px;
      cursor: pointer;
    }
    .timeline li:hover,
    .timeline li.active {
      background: var(--secondary-background-color);
    }
    .timeline li.empty,
    .timeline li.moving {
      cursor: default;
      color: var(--secondary-text-color);
    }
    .timeline ha-icon {
      color: var(--secondary-text-color);
      --mdc-icon-size: 20px;
    }
    .place {
      font-size: 14px;
    }
    .when {
      font-size: 12px;
      color: var(--secondary-text-color);
    }
    .person-wrap {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 2px;
      /* anchors the circle's center on the point */
      transform: translateY(calc(100% - 17px));
    }
    .person-wrap.dim {
      opacity: 0.45;
    }
    .person-stop {
      padding: 1px 6px;
      border-radius: 8px;
      background: var(--c);
      color: #fff;
      font: 600 11px/1.4 sans-serif;
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35);
      white-space: nowrap;
    }
    .person-marker {
      width: 34px;
      height: 34px;
      border-radius: 50%;
      border: 3px solid var(--c);
      background: #fff;
      color: #333;
      display: grid;
      place-items: center;
      font: 600 14px/1 sans-serif;
      overflow: hidden;
      box-shadow: 0 2px 6px rgba(0, 0, 0, 0.4);
    }
    .person-marker img {
      width: 100%;
      height: 100%;
      object-fit: cover;
    }
    .stop-marker {
      padding: 2px 7px;
      border-radius: 10px;
      background: #fff;
      color: #222;
      border: 2px solid var(--c);
      font: 600 11px/1.4 sans-serif;
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35);
      transform: translateY(50%);
      cursor: pointer;
    }
    .gap-marker {
      display: flex;
      align-items: center;
      gap: 2px;
      padding: 1px 6px 1px 3px;
      border-radius: 10px;
      background: #5f6368;
      color: #fff;
      font: 600 11px/1.4 sans-serif;
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35);
      transform: translateY(50%);
      --mdc-icon-size: 14px;
    }
    .person-stop.silent {
      display: flex;
      align-items: center;
      gap: 2px;
      background: #5f6368;
      --mdc-icon-size: 13px;
    }
    .timeline li.gap ha-icon {
      color: var(--warning-color, #f9ab00);
    }
    .stop-marker.active {
      background: var(--c);
      color: #fff;
      transform: translateY(50%) scale(1.15);
    }
  `;
}

/** icon for a period without reports */
function gapIcon(g: SignalGap): string {
  return g.reason === 'battery' ? 'mdi:battery-alert-variant-outline' : 'mdi:signal-off';
}

interface Tuning {
  maxAccuracy: number;
  stopRadius: number;
  stopMinutes: number;
  snapToRoads: boolean;
}
type NumericTuning = 'maxAccuracy' | 'stopRadius' | 'stopMinutes';

/**
 * Road geometry per match request, kept in this browser so each trip is matched only once.
 * Stored compactly ("lat,lng;lat,lng" with 5 decimals) and capped to the most recent entries.
 */
const SNAP_KEY = 'enhanced-map-card:snap-cache';
/** HA user data key holding the PIN record (per HA user, shared by all their devices) */
const PIN_USER_DATA_KEY = 'enhanced_map_card_pin';
/** last activity while unlocked, per browser tab */
const UNLOCK_KEY = 'enhanced-map-card:unlocked';
/** false: road geometry stays in memory only */
let snapPersist = true;
function forgetSnapCache() {
  snapPersist = false;
  snapStore ??= new Map();
  try {
    localStorage.removeItem(SNAP_KEY);
  } catch {
    /* no storage */
  }
}
const SNAP_MAX_ENTRIES = 200;
let snapStore: Map<string, string | null> | undefined;
const snapFailed = new Set<string>();
let snapSaveTimer: number | undefined;
function snapKey(text: string): string {
  let h1 = 5381, h2 = 52711;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = (h1 * 33) ^ c;
    h2 = (h2 * 33) ^ c;
  }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36) + text.length.toString(36);
}
function snapEntries(): Map<string, string | null> {
  if (!snapStore) {
    try {
      snapStore = new Map(JSON.parse(localStorage.getItem(SNAP_KEY) ?? '[]'));
    } catch {
      snapStore = new Map();
    }
  }
  return snapStore;
}
function snapCacheGet(key: string): LatLng[] | null | undefined {
  const store = snapEntries();
  if (!store.has(key)) return undefined;
  const v = store.get(key)!;
  // older versions also stored failures (null): ignore them so those trips are matched again
  return v === null ? undefined : v.split(';').map((p) => { const [lat, lng] = p.split(',').map(Number); return { lat, lng }; });
}
function snapCacheSet(key: string, road: LatLng[]) {
  const store = snapEntries();
  store.delete(key);
  store.set(key, road.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join(';'));
  while (store.size > SNAP_MAX_ENTRIES) store.delete(store.keys().next().value!);
  if (!snapPersist) return;
  window.clearTimeout(snapSaveTimer);
  snapSaveTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(SNAP_KEY, JSON.stringify([...store]));
    } catch {
      // storage full: keep the newer half
      const keep = [...store].slice(-Math.floor(store.size / 2));
      try { localStorage.setItem(SNAP_KEY, JSON.stringify(keep)); } catch { /* no storage */ }
    }
  }, 1000);
}

/** whether the stops list is collapsed, remembered per browser */
const TIMELINE_KEY = 'enhanced-map-card:timeline-hidden';
function loadTimelineHidden(): boolean {
  try {
    return localStorage.getItem(TIMELINE_KEY) === '1';
  } catch {
    return false;
  }
}
function saveTimelineHidden(hidden: boolean) {
  try {
    if (hidden) localStorage.setItem(TIMELINE_KEY, '1');
    else localStorage.removeItem(TIMELINE_KEY);
  } catch {
    /* no storage: applies to this session only */
  }
}

/** settings changed in the tuning panel are saved in this browser and override the YAML */
const TUNING_KEY = 'enhanced-map-card:tuning';
function loadTuning(): Partial<Tuning> {
  try {
    return JSON.parse(localStorage.getItem(TUNING_KEY) ?? '{}');
  } catch {
    return {};
  }
}
function saveTuning(t: Tuning | null) {
  try {
    if (t) localStorage.setItem(TUNING_KEY, JSON.stringify(t));
    else localStorage.removeItem(TUNING_KEY);
  } catch {
    /* no storage: applies to this session only */
  }
}

const SENT_KEY = 'enhanced-map-card:sent-intervals';
function loadSentIntervals(): Record<string, { sec: number; t: number }> {
  try {
    return JSON.parse(localStorage.getItem(SENT_KEY) ?? '{}');
  } catch {
    return {};
  }
}
function saveSentInterval(notify: string, sec: number) {
  try {
    localStorage.setItem(SENT_KEY, JSON.stringify({ ...loadSentIntervals(), [notify]: { sec, t: Date.now() } }));
  } catch {
    /* no storage */
  }
}

function gpsToggle(g: NonNullable<EntityConfig['gps_button']>): ToolbarButton {
  const cmd = (c: string) => ({ message: 'command_high_accuracy_mode', data: { command: c } });
  return {
    icon: 'mdi:crosshairs-gps',
    icon_off: 'mdi:crosshairs-off',
    action: g.notify,
    entity: g.entity,
    data_on: cmd(g.force ? 'force_on' : 'turn_on'),
    data_off: cmd(g.force ? 'force_off' : 'turn_off'),
  };
}

function formatDuration(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h${String(min % 60).padStart(2, '0')}`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

if (!customElements.get('omnium-enhanced-map-card')) {
  customElements.define('omnium-enhanced-map-card', OmniumEnhancedMapCard);
  ((window as any).customCards ??= []).push({
    type: 'omnium-enhanced-map-card',
    name: 'Omnium Enhanced Map Card',
    description: 'Google Maps with a clean track, stops and a timeline',
  });
  console.info(`%cOMNIUM-ENHANCED-MAP-CARD ${VERSION}`, 'color:#4285F4;font-weight:bold');
}
