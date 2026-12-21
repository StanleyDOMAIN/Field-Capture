// Leaflet map for the Field App. Knows nothing about Supabase; app.js tells it
// what to draw and receives events back.
//
// Pins:  blue = to do, green ✓ = done, grey – = skipped, orange = selected / being placed.
// Each pin shows its shot number, plus a symbol, so status isn't shown by colour alone.

const AUSTRALIA = { center: [-28.5, 134.5], zoom: 4 };
const FIT_MAX_ZOOM = 16;

export class FieldMap {
  /**
   * @param {HTMLElement} el  map container
   * @param {{L:any, tileUrl:string, attribution:string, onMarkerTap:(id:string)=>void}} opts
   */
  constructor(el, { L, tileUrl, attribution, onMarkerTap }) {
    this.L = L;
    this.onMarkerTap = onMarkerTap;
    this.markers = new Map();          // shotId -> { marker, key }
    this.placing = null;               // { marker }
    this.me = null;                    // { dot, ring }
    this.watchId = null;
    this.fitted = false;
    this.map = L.map(el, { zoomControl: true, attributionControl: true, tapTolerance: 20 });
    this.map.attributionControl.setPrefix('<a href="https://leafletjs.com" target="_blank" rel="noopener">Leaflet</a>');
    L.tileLayer(tileUrl, { maxZoom: 19, attribution }).addTo(this.map);
    this.map.setView(AUSTRALIA.center, AUSTRALIA.zoom);
  }

  addAttribution(html) { this.map.attributionControl.addAttribution(html); }

  icon(shot, status, selected) {
    const symbol = status === 'completed' ? '✓' : status === 'skipped' ? '–' : '';
    const cls = ['pin', `pin-${status}`];
    if (selected) cls.push('pin-selected');
    if (shot.location_source === 'geocoded') cls.push('pin-approx');
    const n = Number(shot.display_order) || 0; // numbers only: never inject scraped text as HTML
    return this.L.divIcon({
      className: 'pin-wrap',
      html: `<div class="${cls.join(' ')}"><span>${n}${symbol ? `<i>${symbol}</i>` : ''}</span></div>`,
      iconSize: [36, 36],
      iconAnchor: [18, 18],
      popupAnchor: [0, -16],
    });
  }

  /** Draw pins for the given shots. statusOf(shot) -> status; selectedId highlighted. */
  render(shots, statusOf, selectedId) {
    const keep = new Set();
    for (const shot of shots) {
      if (typeof shot.latitude !== 'number' || typeof shot.longitude !== 'number') continue;
      if (this.placing && this.placing.shotId === shot.id) continue; // the draggable pin stands in for it
      keep.add(shot.id);
      const status = statusOf(shot);
      const selected = shot.id === selectedId;
      const key = [shot.latitude, shot.longitude, status, selected, shot.location_source].join('|');
      const existing = this.markers.get(shot.id);
      if (existing && existing.key === key) continue;
      if (existing) {
        existing.marker.setLatLng([shot.latitude, shot.longitude]);
        existing.marker.setIcon(this.icon(shot, status, selected));
        existing.marker.setZIndexOffset(selected ? 1000 : 0);
        existing.key = key;
      } else {
        const marker = this.L.marker([shot.latitude, shot.longitude], {
          icon: this.icon(shot, status, selected), keyboard: true, title: `Shot ${shot.display_order}`,
          zIndexOffset: selected ? 1000 : 0,
        }).addTo(this.map);
        marker.on('click', () => this.onMarkerTap(shot.id));
        this.markers.set(shot.id, { marker, key });
      }
    }
    for (const [id, m] of this.markers) {
      if (!keep.has(id)) { m.marker.remove(); this.markers.delete(id); }
    }
  }

  /** Zoom to show every pin. Falls back to the suburb centre, then Australia. */
  fitAll(fallbackCentre) {
    const pts = [...this.markers.values()].map(m => m.marker.getLatLng());
    if (pts.length === 1) this.map.setView(pts[0], FIT_MAX_ZOOM);
    else if (pts.length > 1) this.map.fitBounds(this.L.latLngBounds(pts), { padding: [36, 36], maxZoom: FIT_MAX_ZOOM });
    else if (fallbackCentre) this.map.setView([fallbackCentre.lat, fallbackCentre.lng], 14);
    else this.map.setView(AUSTRALIA.center, AUSTRALIA.zoom);
    this.fitted = pts.length > 0;
  }

  hasPins() { return this.markers.size > 0; }

  focus(shotId, popupContent) {
    const m = this.markers.get(shotId);
    if (!m) return false;
    this.map.setView(m.marker.getLatLng(), Math.max(this.map.getZoom(), FIT_MAX_ZOOM));
    if (popupContent) this.openPopup(shotId, popupContent);
    return true;
  }

  openPopup(shotId, content) {
    const m = this.markers.get(shotId);
    if (!m) return;
    m.marker.unbindPopup();
    m.marker.bindPopup(content, { maxWidth: 280, minWidth: 220, autoPanPadding: [24, 24], closeButton: true }).openPopup();
  }

  closePopup() { this.map.closePopup(); }

  isPopupOpen(shotId) {
    const m = this.markers.get(shotId);
    return !!(m && m.marker.isPopupOpen && m.marker.isPopupOpen());
  }

  // ---------- Manual placement ----------
  /** Enter placement mode. onPlaced(latlng) fires on map tap and after dragging. */
  startPlacement(shotId, start, onPlaced) {
    this.cancelPlacement();
    this.closePopup();
    const existing = this.markers.get(shotId);
    if (existing) { existing.marker.remove(); this.markers.delete(shotId); }
    this.placing = { shotId, marker: null, onPlaced };
    this._onMapTap = e => this.setPlacement(e.latlng);
    this.map.on('click', this._onMapTap);
    if (start) this.setPlacement(start, true);
  }

  setPlacement(latlng, quiet) {
    if (!this.placing) return;
    const ll = this.L.latLng(latlng.lat, latlng.lng);
    if (!this.placing.marker) {
      const icon = this.L.divIcon({ className: 'pin-wrap', html: '<div class="pin pin-placing"><span>✥</span></div>', iconSize: [40, 40], iconAnchor: [20, 20] });
      this.placing.marker = this.L.marker(ll, { icon, draggable: true, zIndexOffset: 2000, autoPan: true }).addTo(this.map);
      this.placing.marker.on('dragend', () => this.placing && this.placing.onPlaced(this.placing.marker.getLatLng()));
    } else {
      this.placing.marker.setLatLng(ll);
    }
    if (!this.map.getBounds().contains(ll)) this.map.panTo(ll);
    if (!quiet) this.placing.onPlaced(ll);
  }

  placementLatLng() { return this.placing && this.placing.marker ? this.placing.marker.getLatLng() : null; }

  cancelPlacement() {
    if (!this.placing) return;
    if (this.placing.marker) this.placing.marker.remove();
    this.map.off('click', this._onMapTap);
    this.placing = null;
  }

  // ---------- Current location ----------
  /** Start showing the device location. Resolves with the first fix (or rejects). */
  locate({ pan = true } = {}) {
    return new Promise((resolve, reject) => {
      if (!('geolocation' in navigator)) { reject(new Error('Location is not available on this device.')); return; }
      let first = true;
      this.stopLocating();
      this.watchId = navigator.geolocation.watchPosition(pos => {
        const ll = this.L.latLng(pos.coords.latitude, pos.coords.longitude);
        const acc = Math.min(pos.coords.accuracy || 0, 2000);
        if (!this.me) {
          this.me = {
            ring: this.L.circle(ll, { radius: acc, weight: 1, color: '#1a73e8', fillOpacity: 0.12, interactive: false }).addTo(this.map),
            dot: this.L.circleMarker(ll, { radius: 7, weight: 3, color: '#fff', fillColor: '#1a73e8', fillOpacity: 1, interactive: false }).addTo(this.map),
          };
        } else {
          this.me.ring.setLatLng(ll).setRadius(acc);
          this.me.dot.setLatLng(ll);
        }
        if (first) {
          first = false;
          if (pan) this.map.setView(ll, Math.max(this.map.getZoom(), 16));
          resolve(ll);
        }
      }, err => {
        if (first) {
          first = false;
          this.stopLocating();
          reject(new Error(err && err.code === 1
            ? 'Location permission is off. Allow it in your browser or phone settings.'
            : 'Couldn’t get your location. Try again outdoors.'));
        }
      }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 });
    });
  }

  stopLocating() {
    if (this.watchId !== null) navigator.geolocation.clearWatch(this.watchId);
    this.watchId = null;
  }

  lastFix() { return this.me ? this.me.dot.getLatLng() : null; }

  invalidate() { setTimeout(() => this.map.invalidateSize(), 60); }
}
