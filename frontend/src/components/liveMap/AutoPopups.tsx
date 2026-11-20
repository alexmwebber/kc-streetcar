import type { CircleMarker, Marker, Popup, PopupEvent } from "leaflet";
import { useCallback, useEffect, useRef } from "react";
import { useMap } from "react-leaflet";

// At or above this zoom (street level), the stop or streetcar nearest the
// middle of the screen gets its popup opened automatically.
export const AUTO_POPUP_ZOOM = 17;
// How close to the middle a marker must be, as a fraction of the smaller
// viewport dimension (~95px on a phone, ~200px on a laptop).
const NEAR_CENTER_FRACTION = 0.25;

export type PopupLayer = Marker | CircleMarker;

/** Layers whose popup is currently open because of auto-open, not the user. */
export const autoOpenedLayers = new WeakSet<PopupLayer>();

/**
 * Registry of the markers that take part in auto-open, keyed by a stable id
 * ("stop:…", "vehicle:…"). `refFor(key)` returns a stable callback ref.
 */
export function usePopupRegistry() {
  const layersRef = useRef(new Map<string, PopupLayer>());
  const refsRef = useRef(new Map<string, (layer: PopupLayer | null) => void>());

  const refFor = useCallback((key: string) => {
    let ref = refsRef.current.get(key);
    if (!ref) {
      ref = (layer) => {
        if (layer) {
          layersRef.current.set(key, layer);
        } else {
          layersRef.current.delete(key);
          refsRef.current.delete(key);
        }
      };
      refsRef.current.set(key, ref);
    }
    return ref;
  }, []);

  return { layers: layersRef.current, refFor };
}

interface AutoPopupControllerProps {
  layers: Map<string, PopupLayer>;
  /** Changes whenever markers may have moved (each poll), to re-check. */
  refreshKey: number;
}

/**
 * Opens the popup of the marker nearest the map's center once the user is
 * zoomed in to AUTO_POPUP_ZOOM, and closes it again when they zoom out or
 * pan away. It stays out of the way of the user's own popups:
 *  - while a popup the user opened (hover/click) is showing, it does nothing;
 *  - closing a popup (× or clicking the map) dismisses that marker until the
 *    user moves on to a different one, so it doesn't immediately pop back.
 */
export function AutoPopupController({ layers, refreshKey }: AutoPopupControllerProps) {
  const map = useMap();
  const evaluateRef = useRef<() => void>(() => {});

  useEffect(() => {
    let autoKey: string | null = null;
    let autoPopup: Popup | null = null;
    let autoPopupAutoPan: boolean | undefined;
    let manualPopup: Popup | null = null;
    let dismissedKey: string | null = null;
    // True while this controller opens/closes popups itself, so the map's
    // popupopen/popupclose handlers can tell those apart from the user's.
    let busy = false;

    const keyOfPopup = (popup: Popup) => {
      for (const [key, layer] of layers) if (layer.getPopup() === popup) return key;
      return null;
    };

    const nearestKey = () => {
      const size = map.getSize();
      const middle = size.divideBy(2);
      let best: string | null = null;
      let bestDistance = Math.min(size.x, size.y) * NEAR_CENTER_FRACTION;
      for (const [key, layer] of layers) {
        const distance = map.latLngToContainerPoint(layer.getLatLng()).distanceTo(middle);
        if (distance <= bestDistance) {
          best = key;
          bestDistance = distance;
        }
      }
      return best;
    };

    const forgetAuto = () => {
      const layer = autoKey ? layers.get(autoKey) : undefined;
      if (layer) autoOpenedLayers.delete(layer);
      if (autoPopup) autoPopup.options.autoPan = autoPopupAutoPan;
      autoKey = null;
      autoPopup = null;
    };

    const closeAuto = () => {
      const layer = autoKey ? layers.get(autoKey) : undefined;
      busy = true;
      layer?.closePopup();
      busy = false;
      forgetAuto();
    };

    const openAuto = (key: string) => {
      const layer = layers.get(key);
      const popup = layer?.getPopup();
      if (!layer || !popup) return;
      // The marker is already near the middle, so don't let the popup pan the
      // map to fit itself: that pan would re-trigger this check mid-gesture.
      autoPopupAutoPan = popup.options.autoPan;
      popup.options.autoPan = false;
      autoOpenedLayers.add(layer);
      busy = true;
      layer.openPopup();
      busy = false;
      autoKey = key;
      autoPopup = popup;
    };

    const evaluate = () => {
      if (manualPopup) return;
      const target = map.getZoom() >= AUTO_POPUP_ZOOM ? nearestKey() : null;
      if (target !== dismissedKey) dismissedKey = null;
      const wanted = dismissedKey ? null : target;
      if (wanted === autoKey) return;
      if (autoKey) closeAuto();
      if (wanted) openAuto(wanted);
    };
    evaluateRef.current = evaluate;

    const onPopupOpen = (e: PopupEvent) => {
      if (busy || e.popup === autoPopup) return;
      manualPopup = e.popup;
    };

    const onPopupClose = (e: PopupEvent) => {
      if (busy) return;
      let closedKey: string | null;
      if (e.popup === autoPopup) {
        closedKey = autoKey;
        forgetAuto();
      } else if (e.popup === manualPopup) {
        closedKey = keyOfPopup(e.popup);
        manualPopup = null;
      } else {
        return;
      }
      // Opening another popup closes the current one first (in the same tick),
      // so wait a beat to tell "replaced by another popup" from "dismissed".
      queueMicrotask(() => {
        if (manualPopup) return;
        dismissedKey = closedKey;
        evaluate();
      });
    };

    map.on("moveend", evaluate);
    map.on("popupopen", onPopupOpen);
    map.on("popupclose", onPopupClose);
    return () => {
      map.off("moveend", evaluate);
      map.off("popupopen", onPopupOpen);
      map.off("popupclose", onPopupClose);
      evaluateRef.current = () => {};
    };
  }, [map, layers]);

  // Streetcars move between polls; re-check which marker is nearest.
  useEffect(() => {
    evaluateRef.current();
  }, [refreshKey]);

  return null;
}
