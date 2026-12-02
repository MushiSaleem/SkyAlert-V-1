import React, { useMemo, useState } from 'react';
import type { AlertSeverity } from '../types/alert';
import { Globe2, Plane, CheckCircle2, AlertTriangle } from 'lucide-react';

export interface HeatMapIncident {
  id: string;
  severity: AlertSeverity;
  status?: 'ACTIVE' | 'RESOLVED';
  isFilteredOut?: boolean;
  isDuplicateDropped?: boolean;
  autoResolved?: boolean;
  impactedAirports: string[];
  estimatedDelayedFlights: number;
  estimatedCancelledFlights: number;
  telemetrySource?: 'FLIGHTAWARE_LIVE' | 'HEADLINE_REPORTED' | 'ESTIMATED' | 'MANUAL_UNVERIFIED' | 'UNVERIFIED';
}

interface DisruptionHeatMapProps<T extends HeatMapIncident = HeatMapIncident> {
  newsItems: T[];
  selectedItem: T | null;
  onSelectItem: (item: T) => void;
  variant?: 'console' | 'wallboard';
}

type RegionKey =
  | 'NORTH_AMERICA'
  | 'EUROPE_NAT'
  | 'MIDDLE_EAST'
  | 'EAST_ASIA_JAPAN'
  | 'SE_ASIA_PACIFIC'
  | 'LATAM_AFRICA';

interface HubCoord {
  code: string;
  city: string;
  lat: number;
  lon: number;
  region: RegionKey;
}

const GLOBAL_HUB_COORDS: HubCoord[] = [
  // North America
  { code: 'ANC', city: 'Anchorage', lat: 61.17, lon: -149.99, region: 'NORTH_AMERICA' },
  { code: 'SEA', city: 'Seattle', lat: 47.45, lon: -122.31, region: 'NORTH_AMERICA' },
  { code: 'SFO', city: 'San Francisco', lat: 37.62, lon: -122.38, region: 'NORTH_AMERICA' },
  { code: 'LAX', city: 'Los Angeles', lat: 33.94, lon: -118.41, region: 'NORTH_AMERICA' },
  { code: 'SNA', city: 'Orange County', lat: 33.68, lon: -117.87, region: 'NORTH_AMERICA' },
  { code: 'DEN', city: 'Denver', lat: 39.86, lon: -104.67, region: 'NORTH_AMERICA' },
  { code: 'DFW', city: 'Dallas/Ft Worth', lat: 32.9, lon: -97.04, region: 'NORTH_AMERICA' },
  { code: 'IAH', city: 'Houston', lat: 29.99, lon: -95.34, region: 'NORTH_AMERICA' },
  { code: 'MSP', city: 'Minneapolis', lat: 44.88, lon: -93.22, region: 'NORTH_AMERICA' },
  { code: 'DTW', city: 'Detroit', lat: 42.21, lon: -83.35, region: 'NORTH_AMERICA' },
  { code: 'ORD', city: 'Chicago', lat: 41.98, lon: -87.9, region: 'NORTH_AMERICA' },
  { code: 'ATL', city: 'Atlanta', lat: 33.64, lon: -84.43, region: 'NORTH_AMERICA' },
  { code: 'CLT', city: 'Charlotte', lat: 35.21, lon: -80.94, region: 'NORTH_AMERICA' },
  { code: 'MIA', city: 'Miami', lat: 25.8, lon: -80.29, region: 'NORTH_AMERICA' },
  { code: 'JFK', city: 'New York JFK', lat: 40.64, lon: -73.78, region: 'NORTH_AMERICA' },
  { code: 'LGA', city: 'New York LaGuardia', lat: 40.77, lon: -73.87, region: 'NORTH_AMERICA' },
  { code: 'EWR', city: 'Newark', lat: 40.69, lon: -74.17, region: 'NORTH_AMERICA' },
  { code: 'BOS', city: 'Boston', lat: 42.37, lon: -71.01, region: 'NORTH_AMERICA' },
  { code: 'PHX', city: 'Phoenix', lat: 33.43, lon: -112.01, region: 'NORTH_AMERICA' },
  { code: 'LAS', city: 'Las Vegas', lat: 36.08, lon: -115.15, region: 'NORTH_AMERICA' },
  { code: 'SAN', city: 'San Diego', lat: 32.73, lon: -117.19, region: 'NORTH_AMERICA' },
  { code: 'YYZ', city: 'Toronto', lat: 43.68, lon: -79.63, region: 'NORTH_AMERICA' },
  { code: 'HNL', city: 'Honolulu', lat: 21.32, lon: -157.92, region: 'NORTH_AMERICA' },

  // Europe & North Atlantic
  { code: 'KEF', city: 'Reykjavik', lat: 63.98, lon: -22.61, region: 'EUROPE_NAT' },
  { code: 'DUB', city: 'Dublin', lat: 53.42, lon: -6.27, region: 'EUROPE_NAT' },
  { code: 'LHR', city: 'London Heathrow', lat: 51.47, lon: -0.45, region: 'EUROPE_NAT' },
  { code: 'LGW', city: 'London Gatwick', lat: 51.15, lon: -0.19, region: 'EUROPE_NAT' },
  { code: 'CDG', city: 'Paris CDG', lat: 49.01, lon: 2.55, region: 'EUROPE_NAT' },
  { code: 'ORY', city: 'Paris Orly', lat: 48.72, lon: 2.38, region: 'EUROPE_NAT' },
  { code: 'BRU', city: 'Brussels National', lat: 50.9, lon: 4.48, region: 'EUROPE_NAT' },
  { code: 'CRL', city: 'Brussels Charleroi', lat: 50.46, lon: 4.45, region: 'EUROPE_NAT' },
  { code: 'AMS', city: 'Amsterdam', lat: 52.31, lon: 4.76, region: 'EUROPE_NAT' },
  { code: 'FRA', city: 'Frankfurt', lat: 50.03, lon: 8.57, region: 'EUROPE_NAT' },
  { code: 'MUC', city: 'Munich', lat: 48.35, lon: 11.79, region: 'EUROPE_NAT' },
  { code: 'BER', city: 'Berlin', lat: 52.37, lon: 13.52, region: 'EUROPE_NAT' },
  { code: 'ZRH', city: 'Zurich', lat: 47.46, lon: 8.55, region: 'EUROPE_NAT' },
  { code: 'VIE', city: 'Vienna', lat: 48.11, lon: 16.57, region: 'EUROPE_NAT' },
  { code: 'CPH', city: 'Copenhagen', lat: 55.62, lon: 12.66, region: 'EUROPE_NAT' },
  { code: 'ARN', city: 'Stockholm', lat: 59.65, lon: 17.92, region: 'EUROPE_NAT' },
  { code: 'WAW', city: 'Warsaw', lat: 52.17, lon: 20.97, region: 'EUROPE_NAT' },
  { code: 'LIS', city: 'Lisbon', lat: 38.78, lon: -9.14, region: 'EUROPE_NAT' },
  { code: 'MAD', city: 'Madrid', lat: 40.47, lon: -3.56, region: 'EUROPE_NAT' },
  { code: 'BCN', city: 'Barcelona', lat: 41.3, lon: 2.08, region: 'EUROPE_NAT' },
  { code: 'FCO', city: 'Rome', lat: 41.8, lon: 12.24, region: 'EUROPE_NAT' },
  { code: 'MXP', city: 'Milan Malpensa', lat: 45.63, lon: 8.72, region: 'EUROPE_NAT' },
  { code: 'ATH', city: 'Athens', lat: 37.94, lon: 23.94, region: 'EUROPE_NAT' },
  { code: 'IST', city: 'Istanbul', lat: 41.27, lon: 28.75, region: 'EUROPE_NAT' },

  // Middle East
  { code: 'TLV', city: 'Tel Aviv', lat: 32.01, lon: 34.89, region: 'MIDDLE_EAST' },
  { code: 'DXB', city: 'Dubai', lat: 25.25, lon: 55.36, region: 'MIDDLE_EAST' },
  { code: 'DOH', city: 'Doha', lat: 25.27, lon: 51.61, region: 'MIDDLE_EAST' },
  { code: 'AUH', city: 'Abu Dhabi', lat: 24.43, lon: 54.65, region: 'MIDDLE_EAST' },
  { code: 'RUH', city: 'Riyadh', lat: 24.96, lon: 46.7, region: 'MIDDLE_EAST' },

  // East Asia & Japan
  { code: 'PEK', city: 'Beijing', lat: 40.08, lon: 116.58, region: 'EAST_ASIA_JAPAN' },
  { code: 'PVG', city: 'Shanghai', lat: 31.14, lon: 121.81, region: 'EAST_ASIA_JAPAN' },
  { code: 'ICN', city: 'Seoul Incheon', lat: 37.46, lon: 126.44, region: 'EAST_ASIA_JAPAN' },
  { code: 'HKG', city: 'Hong Kong', lat: 22.31, lon: 113.91, region: 'EAST_ASIA_JAPAN' },
  { code: 'TPE', city: 'Taipei', lat: 25.08, lon: 121.23, region: 'EAST_ASIA_JAPAN' },
  { code: 'KIX', city: 'Osaka Kansai', lat: 34.43, lon: 135.24, region: 'EAST_ASIA_JAPAN' },
  { code: 'HND', city: 'Tokyo Haneda', lat: 35.55, lon: 139.78, region: 'EAST_ASIA_JAPAN' },
  { code: 'NRT', city: 'Tokyo Narita', lat: 35.77, lon: 140.39, region: 'EAST_ASIA_JAPAN' },
  { code: 'SDJ', city: 'Sendai', lat: 38.14, lon: 140.92, region: 'EAST_ASIA_JAPAN' },

  // Southeast Asia & Oceania
  { code: 'DEL', city: 'New Delhi', lat: 28.56, lon: 77.1, region: 'SE_ASIA_PACIFIC' },
  { code: 'BKK', city: 'Bangkok', lat: 13.69, lon: 100.75, region: 'SE_ASIA_PACIFIC' },
  { code: 'SIN', city: 'Singapore', lat: 1.36, lon: 103.99, region: 'SE_ASIA_PACIFIC' },
  { code: 'CGK', city: 'Jakarta', lat: -6.13, lon: 106.66, region: 'SE_ASIA_PACIFIC' },
  { code: 'MNL', city: 'Manila', lat: 14.51, lon: 121.02, region: 'SE_ASIA_PACIFIC' },
  { code: 'POM', city: 'Port Moresby', lat: -9.44, lon: 147.22, region: 'SE_ASIA_PACIFIC' },
  { code: 'HIR', city: 'Honiara', lat: -9.43, lon: 160.05, region: 'SE_ASIA_PACIFIC' },
  { code: 'BNE', city: 'Brisbane', lat: -27.38, lon: 153.12, region: 'SE_ASIA_PACIFIC' },
  { code: 'SYD', city: 'Sydney', lat: -33.95, lon: 151.18, region: 'SE_ASIA_PACIFIC' },
  { code: 'AKL', city: 'Auckland', lat: -37.01, lon: 174.79, region: 'SE_ASIA_PACIFIC' },

  // Latin America & Africa
  { code: 'MEX', city: 'Mexico City', lat: 19.44, lon: -99.07, region: 'LATAM_AFRICA' },
  { code: 'BOG', city: 'Bogota', lat: 4.7, lon: -74.15, region: 'LATAM_AFRICA' },
  { code: 'LIM', city: 'Lima', lat: -12.02, lon: -77.11, region: 'LATAM_AFRICA' },
  { code: 'GRU', city: 'Sao Paulo', lat: -23.43, lon: -46.47, region: 'LATAM_AFRICA' },
  { code: 'SCL', city: 'Santiago', lat: -33.39, lon: -70.79, region: 'LATAM_AFRICA' },
  { code: 'CAI', city: 'Cairo', lat: 30.12, lon: 31.41, region: 'LATAM_AFRICA' },
  { code: 'JNB', city: 'Johannesburg', lat: -26.14, lon: 28.25, region: 'LATAM_AFRICA' },
];

const REGION_META: Array<{ key: RegionKey; label: string }> = [
  { key: 'NORTH_AMERICA', label: 'North America' },
  { key: 'EUROPE_NAT', label: 'Europe & N. Atlantic' },
  { key: 'MIDDLE_EAST', label: 'Middle East & Gulf' },
  { key: 'EAST_ASIA_JAPAN', label: 'East Asia & Japan' },
  { key: 'SE_ASIA_PACIFIC', label: 'SE Asia & Pacific' },
  { key: 'LATAM_AFRICA', label: 'Latin America & Africa' },
];

// Equirectangular projection inside 1000x460 SVG viewport
function projectLatLon(lat: number, lon: number): { x: number; y: number } {
  const x = ((lon + 180) / 360) * 1000;
  const clampedLat = Math.max(-55, Math.min(76, lat));
  const y = ((76 - clampedLat) / 131) * 440 + 10;
  return { x, y };
}

// Accurate equirectangular landmass polygons mapped to projectLatLon(lat, lon)
const CONTINENT_POLYGONS: Array<Array<[number, number]>> = [
  // North America
  [
    [70, -162], [71, -156], [69, -135], [70, -118], [73, -95], [70, -82], [63, -78], [60, -64],
    [53, -55], [47, -53], [45, -66], [42, -70], [40, -74], [35, -75], [31, -81], [25, -80],
    [29, -84], [29, -90], [26, -97], [21, -97], [21, -87], [18, -88], [14, -83], [9, -78],
    [8, -82], [14, -92], [18, -104], [24, -107], [31, -114], [33, -118], [38, -123], [48, -125],
    [55, -133], [60, -148], [55, -162], [62, -166], [66, -166],
  ],
  // Greenland
  [
    [82, -32], [80, -18], [72, -22], [65, -39], [60, -44], [66, -53], [75, -58], [78, -70], [82, -50],
  ],
  // Iceland
  [[66, -24], [66, -14], [64, -14], [64, -23]],
  // South America
  [
    [11, -74], [12, -70], [10, -62], [6, -53], [0, -49], [-5, -35], [-13, -38], [-23, -42],
    [-33, -52], [-41, -63], [-52, -68], [-55, -67], [-54, -73], [-45, -75], [-33, -72],
    [-18, -70], [-5, -81], [2, -79], [8, -77],
  ],
  // Great Britain & Ireland
  [[58, -6], [58, -2], [53, 1], [50, -5], [54, -5]],
  [[55, -8], [54, -6], [51, -9], [53, -10]],
  // Continental Europe & Scandinavia
  [
    [36, -9], [43, -9], [44, -2], [48, -4], [51, 2], [54, 8], [57, 9], [58, 5], [64, 10],
    [71, 25], [69, 32], [66, 40], [68, 58], [60, 58], [50, 48], [46, 38], [45, 30], [41, 29],
    [38, 24], [40, 20], [44, 14], [40, 18], [38, 15], [44, 9], [43, 3], [36, -5],
  ],
  // Africa
  [
    [36, -6], [37, 10], [32, 15], [31, 32], [22, 37], [12, 44], [11, 51], [2, 45], [-10, 40],
    [-25, 35], [-34, 24], [-34, 18], [-22, 14], [-10, 13], [4, 9], [5, -8], [15, -17], [28, -13],
  ],
  // Madagascar
  [[-12, 49], [-16, 50], [-25, 47], [-25, 44], [-16, 45]],
  // Arabian Peninsula + Asia
  [
    [41, 27], [42, 41], [47, 48], [55, 58], [68, 60], [73, 82], [75, 110], [70, 140], [66, 175],
    [60, 165], [53, 142], [43, 132], [38, 128], [35, 129], [39, 122], [35, 120], [30, 122],
    [22, 114], [20, 106], [10, 107], [8, 103], [2, 104], [7, 99], [16, 97], [22, 91], [16, 81],
    [8, 77], [21, 72], [25, 62], [26, 56], [29, 49], [23, 59], [16, 53], [13, 45], [28, 35], [36, 36],
  ],
  // Japan Archipelago
  [[45, 142], [43, 145], [40, 142], [36, 141], [34, 136], [31, 131], [34, 130], [38, 139]],
  // Taiwan & Philippines
  [[25, 121], [22, 121], [24, 120]],
  [[18, 122], [14, 124], [7, 126], [7, 122], [14, 120]],
  // Indonesia Maritime (Sumatra, Java, Borneo, Sulawesi, PNG)
  [[5, 95], [-6, 106], [-8, 115], [-8, 106], [1, 98]],
  [[6, 117], [1, 118], [-3, 115], [-2, 109], [3, 112]],
  [[-1, 131], [-5, 141], [-10, 150], [-9, 142], [-5, 135]],
  // Australia
  [
    [-12, 131], [-11, 142], [-18, 146], [-27, 153], [-37, 150], [-38, 141], [-34, 135],
    [-34, 115], [-22, 114], [-15, 125],
  ],
  // New Zealand
  [[-35, 173], [-38, 178], [-46, 168], [-42, 172]],
];

const TRUNK_CORRIDORS: Array<[string, string]> = [
  ['JFK', 'LHR'],
  ['ORD', 'LHR'],
  ['SFO', 'HND'],
  ['LAX', 'SYD'],
  ['LHR', 'DXB'],
  ['FRA', 'SIN'],
  ['DXB', 'SIN'],
  ['SIN', 'HKG'],
  ['HKG', 'HND'],
  ['MIA', 'GRU'],
];

const SEVERITY_RANK: Record<AlertSeverity, number> = {
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  CRITICAL: 4,
};

export function DisruptionHeatMap<T extends HeatMapIncident = HeatMapIncident>({
  newsItems,
  selectedItem,
  onSelectItem,
  variant = 'console',
}: DisruptionHeatMapProps<T>) {
  const [hoveredHub, setHoveredHub] = useState<string | null>(null);
  const isWallboard = variant === 'wallboard';

  const hubCoordLookup = useMemo(
    () => new Map(GLOBAL_HUB_COORDS.map((h) => [h.code, h])),
    []
  );

  const continentSvgPaths = useMemo(
    () =>
      CONTINENT_POLYGONS.map(
        (poly) =>
          'M ' +
          poly
            .map(([lat, lon]) => {
              const { x, y } = projectLatLon(lat, lon);
              return `${x.toFixed(1)},${y.toFixed(1)}`;
            })
            .join(' L ') +
          ' Z'
      ),
    []
  );

  const activeAlerts = useMemo(
    () =>
      newsItems.filter((i) => {
        if (i.status !== 'ACTIVE' || i.isFilteredOut || i.isDuplicateDropped) return false;
        if (isWallboard) {
          return i.severity === 'CRITICAL' || i.severity === 'HIGH';
        }
        return true;
      }),
    [newsItems, isWallboard]
  );

  const autoResolvedAlerts = useMemo(
    () => newsItems.filter((i) => i.status === 'RESOLVED' && i.autoResolved),
    [newsItems]
  );

  const hubStatusMap = useMemo(() => {
    const map = new Map<
      string,
      {
        maxSeverity: AlertSeverity;
        alertCount: number;
        resolvedCount: number;
        totalDelayedFlights: number;
        topItem: T | null;
      }
    >();

    for (const item of activeAlerts) {
      for (const rawCode of item.impactedAirports || []) {
        const code = rawCode.toUpperCase();
        const prev = map.get(code) || {
          maxSeverity: 'LOW' as AlertSeverity,
          alertCount: 0,
          resolvedCount: 0,
          totalDelayedFlights: 0,
          topItem: null,
        };
        const isHigher = SEVERITY_RANK[item.severity] >= SEVERITY_RANK[prev.maxSeverity];
        const hasVerifiedCounts =
          item.telemetrySource === 'FLIGHTAWARE_LIVE' ||
          item.telemetrySource === 'HEADLINE_REPORTED' ||
          item.telemetrySource === undefined;
        map.set(code, {
          maxSeverity: isHigher ? item.severity : prev.maxSeverity,
          alertCount: prev.alertCount + 1,
          resolvedCount: prev.resolvedCount,
          totalDelayedFlights:
            prev.totalDelayedFlights + (hasVerifiedCounts ? item.estimatedDelayedFlights || 0 : 0),
          topItem: isHigher || !prev.topItem ? item : prev.topItem,
        });
      }
    }

    for (const item of newsItems.filter((i) => i.status === 'RESOLVED')) {
      for (const rawCode of item.impactedAirports || []) {
        const code = rawCode.toUpperCase();
        const prev = map.get(code);
        if (prev) {
          prev.resolvedCount += 1;
        } else {
          map.set(code, {
            maxSeverity: 'LOW',
            alertCount: 0,
            resolvedCount: 1,
            totalDelayedFlights: 0,
            topItem: item,
          });
        }
      }
    }

    return map;
  }, [activeAlerts, newsItems]);

  const regionalHeat = useMemo(() => {
    const summary: Record<
      RegionKey,
      { activeCount: number; flightsImpacted: number; maxSeverity: AlertSeverity }
    > = {
      NORTH_AMERICA: { activeCount: 0, flightsImpacted: 0, maxSeverity: 'LOW' },
      EUROPE_NAT: { activeCount: 0, flightsImpacted: 0, maxSeverity: 'LOW' },
      MIDDLE_EAST: { activeCount: 0, flightsImpacted: 0, maxSeverity: 'LOW' },
      EAST_ASIA_JAPAN: { activeCount: 0, flightsImpacted: 0, maxSeverity: 'LOW' },
      SE_ASIA_PACIFIC: { activeCount: 0, flightsImpacted: 0, maxSeverity: 'LOW' },
      LATAM_AFRICA: { activeCount: 0, flightsImpacted: 0, maxSeverity: 'LOW' },
    };

    for (const item of activeAlerts) {
      const regionsHit = new Set<RegionKey>();
      for (const ap of item.impactedAirports || []) {
        const hub = hubCoordLookup.get(ap.toUpperCase());
        if (hub) regionsHit.add(hub.region);
      }
      const hasVerifiedCounts =
        item.telemetrySource === 'FLIGHTAWARE_LIVE' ||
        item.telemetrySource === 'HEADLINE_REPORTED' ||
        item.telemetrySource === undefined;
      for (const reg of regionsHit) {
        summary[reg].activeCount += 1;
        if (hasVerifiedCounts) {
          summary[reg].flightsImpacted += (item.estimatedDelayedFlights || 0) + (item.estimatedCancelledFlights || 0);
        }
        if (SEVERITY_RANK[item.severity] > SEVERITY_RANK[summary[reg].maxSeverity]) {
          summary[reg].maxSeverity = item.severity;
        }
      }
    }

    return summary;
  }, [activeAlerts, hubCoordLookup]);

  const inspectedCode = hoveredHub || selectedItem?.impactedAirports?.[0]?.toUpperCase() || null;
  const inspectedHub = inspectedCode ? hubCoordLookup.get(inspectedCode) : null;
  const inspectedState = inspectedCode ? hubStatusMap.get(inspectedCode) : undefined;

  return (
    <section
      aria-label="Global Disruption Heat Map"
      className="rounded-xl bg-[#0d1523] border border-slate-800 p-4 md:p-5 space-y-3.5"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
        <div className="flex items-center gap-2.5">
          {!isWallboard && (
            <div className="p-2 rounded-lg bg-[#111c2e] border border-slate-700/80">
              <Globe2 className="w-4 h-4 text-sky-400" />
            </div>
          )}
          <div>
            <div className="text-[11px] font-mono uppercase tracking-wider text-slate-400">
              Live Global Hub Telemetry
            </div>
            <h2 className="text-base md:text-lg font-semibold text-white tracking-tight">
              Global Disruption Heatmap
            </h2>
          </div>
        </div>

        {/* Heat Intensity Legend */}
        <div className="flex flex-wrap items-center gap-3.5 text-xs text-slate-300 font-mono">
          <span className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-red-500" />
            <span className="text-red-200">Critical</span>
          </span>
          <span className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-amber-500" />
            <span className="text-amber-200">High</span>
          </span>
          <span className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-sky-400" />
            <span className="text-sky-200">Medium</span>
          </span>
          <span className="flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-emerald-400" />
            <span className="text-emerald-200">Clear</span>
          </span>
        </div>
      </div>

      {/* Interactive World SVG Heat Map - Exact 1000:460 Aspect Ratio */}
      <div className="relative rounded-lg border border-slate-800 bg-[#081326] overflow-hidden">
        <svg
          viewBox="0 0 1000 460"
          preserveAspectRatio="xMidYMid meet"
          className={`w-full aspect-[1000/460] block select-none ${
            isWallboard ? 'max-h-[380px]' : 'max-h-[410px]'
          }`}
          role="img"
          aria-label="Global aviation hub disruption heat map"
        >
          <defs>
            <radialGradient id="ocean-glow" cx="50%" cy="45%" r="65%">
              <stop offset="0%" stopColor="#132c52" />
              <stop offset="65%" stopColor="#0b1c38" />
              <stop offset="100%" stopColor="#071327" />
            </radialGradient>
            <radialGradient id="heat-critical" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="rgba(239, 68, 68, 0.85)" />
              <stop offset="45%" stopColor="rgba(239, 68, 68, 0.35)" />
              <stop offset="100%" stopColor="rgba(239, 68, 68, 0)" />
            </radialGradient>
            <radialGradient id="heat-high" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="rgba(249, 115, 22, 0.8)" />
              <stop offset="50%" stopColor="rgba(249, 115, 22, 0.3)" />
              <stop offset="100%" stopColor="rgba(249, 115, 22, 0)" />
            </radialGradient>
            <radialGradient id="heat-medium" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="rgba(245, 158, 11, 0.72)" />
              <stop offset="50%" stopColor="rgba(245, 158, 11, 0.25)" />
              <stop offset="100%" stopColor="rgba(245, 158, 11, 0)" />
            </radialGradient>
          </defs>

          {/* Deep Ocean Backdrop */}
          <rect x="0" y="0" width="1000" height="460" fill="url(#ocean-glow)" />

          {/* Crisp Latitude / Longitude Graticule */}
          <g stroke="rgba(125, 211, 252, 0.14)" strokeWidth="0.9" strokeDasharray="3 4">
            {[85, 170, 255, 340].map((y) => (
              <line key={`lat-${y}`} x1="0" y1={y} x2="1000" y2={y} />
            ))}
            {[166, 333, 500, 666, 833].map((x) => (
              <line key={`lon-${x}`} x1={x} y1="0" x2={x} y2="460" />
            ))}
          </g>

          {/* Equator reference line */}
          <line
            x1="0"
            y1={projectLatLon(0, 0).y}
            x2="1000"
            y2={projectLatLon(0, 0).y}
            stroke="rgba(56, 189, 248, 0.22)"
            strokeWidth="1"
          />

          {/* High-Contrast Continents */}
          <g fill="#2b4670" stroke="#7aa4db" strokeWidth="1.4" strokeLinejoin="round">
            {continentSvgPaths.map((d, idx) => (
              <path key={idx} d={d} />
            ))}
          </g>

          {/* Intercontinental Trunk Flight Corridors */}
          <g fill="none" stroke="rgba(125, 211, 252, 0.18)" strokeWidth="1" strokeDasharray="2 3">
            {TRUNK_CORRIDORS.map(([fromCode, toCode]) => {
              const a = hubCoordLookup.get(fromCode);
              const b = hubCoordLookup.get(toCode);
              if (!a || !b) return null;
              const p1 = projectLatLon(a.lat, a.lon);
              const p2 = projectLatLon(b.lat, b.lon);
              const midX = (p1.x + p2.x) / 2;
              const midY = Math.min(p1.y, p2.y) - 18;
              return (
                <path
                  key={`${fromCode}-${toCode}`}
                  d={`M ${p1.x},${p1.y} Q ${midX},${midY} ${p2.x},${p2.y}`}
                />
              );
            })}
          </g>

          {/* Heat Plumes for Disrupted Hubs */}
          {GLOBAL_HUB_COORDS.map((hub) => {
            const st = hubStatusMap.get(hub.code);
            if (!st || st.alertCount === 0) return null;
            const { x, y } = projectLatLon(hub.lat, hub.lon);
            const radius =
              st.maxSeverity === 'CRITICAL' ? 68 : st.maxSeverity === 'HIGH' ? 52 : 38;
            const gradId =
              st.maxSeverity === 'CRITICAL'
                ? 'url(#heat-critical)'
                : st.maxSeverity === 'HIGH'
                ? 'url(#heat-high)'
                : 'url(#heat-medium)';

            return (
              <circle
                key={`plume-${hub.code}`}
                cx={x}
                cy={y}
                r={radius}
                fill={gradId}
                className="pointer-events-none"
              />
            );
          })}

          {/* Hub Markers */}
          {GLOBAL_HUB_COORDS.map((hub) => {
            const st = hubStatusMap.get(hub.code);
            const isActive = !!st && st.alertCount > 0;
            const isResolvedOnly = !!st && st.alertCount === 0 && st.resolvedCount > 0;
            const isSelected =
              selectedItem?.impactedAirports?.some((a) => a.toUpperCase() === hub.code) ||
              hoveredHub === hub.code;
            const { x, y } = projectLatLon(hub.lat, hub.lon);

            const fillColor = isActive
              ? st.maxSeverity === 'CRITICAL'
                ? '#ff3b3b'
                : st.maxSeverity === 'HIGH'
                ? '#ff851b'
                : '#fbbf24'
              : isResolvedOnly
              ? '#34d399'
              : '#38bdf8';

            const showLabel =
              isActive ||
              isSelected ||
              ['LAX', 'JFK', 'ORD', 'LHR', 'FRA', 'DXB', 'SIN', 'HKG', 'HND', 'SYD', 'GRU'].includes(hub.code);

            return (
              <g
                key={hub.code}
                transform={`translate(${x},${y})`}
                className="cursor-pointer"
                onMouseEnter={() => setHoveredHub(hub.code)}
                onMouseLeave={() => setHoveredHub(null)}
                onClick={() => {
                  if (st?.topItem) onSelectItem(st.topItem);
                }}
              >
                {isActive && (
                  <>
                    <circle
                      r={14}
                      fill="none"
                      stroke={fillColor}
                      strokeWidth="1.2"
                      strokeOpacity="0.45"
                    />
                    <circle
                      r={9}
                      fill="none"
                      stroke={fillColor}
                      strokeWidth="1.6"
                      strokeOpacity="0.85"
                    />
                  </>
                )}
                <circle
                  r={isActive ? 5.2 : isSelected ? 4.5 : 3.1}
                  fill={fillColor}
                  stroke="#081529"
                  strokeWidth="1.2"
                />
                {showLabel && (
                  <text
                    y={-9}
                    textAnchor="middle"
                    fill={isActive ? '#ffffff' : '#cbd5e1'}
                    fontSize={isActive ? '10.5' : '9'}
                    fontWeight={isActive ? '700' : '500'}
                    fontFamily="JetBrains Mono, monospace"
                    stroke="#081529"
                    strokeWidth="2.5"
                    paintOrder="stroke"
                    className="pointer-events-none"
                  >
                    {hub.code}
                  </text>
                )}
              </g>
            );
          })}
        </svg>

        {/* Live Inspector Strip */}
        <div className="px-3.5 py-2 bg-[#070f1e] border-t border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs">
          {inspectedHub ? (
            <div className="flex flex-wrap items-center gap-2">
              <Plane className="w-3.5 h-3.5 text-sky-400 shrink-0" />
              <span className="font-mono font-semibold text-white">
                {inspectedHub.code}
              </span>
              <span className="text-slate-300">{inspectedHub.city}</span>
              <span aria-hidden="true" className="text-slate-600">·</span>
              {inspectedState && inspectedState.alertCount > 0 ? (
                <>
                  <span
                    className={`font-semibold ${
                      inspectedState.maxSeverity === 'CRITICAL'
                        ? 'text-red-300'
                        : inspectedState.maxSeverity === 'HIGH'
                        ? 'text-amber-300'
                        : 'text-sky-300'
                    }`}
                  >
                    {inspectedState.maxSeverity} ({inspectedState.alertCount} active)
                  </span>
                  <span aria-hidden="true" className="text-slate-600">·</span>
                  <span className="font-mono text-slate-200 tabular-nums">
                    {inspectedState.totalDelayedFlights === 0
                      ? 'Impact volume not yet verified'
                      : `${inspectedState.totalDelayedFlights.toLocaleString()} flights impacted`}
                  </span>
                </>
              ) : (
                <span className="text-emerald-300 flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5" /> Normal Operations
                </span>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-2 text-slate-300">
              <Globe2 className="w-3.5 h-3.5 text-sky-400 shrink-0" />
              <span>
                Select or hover an airport hub to inspect live disruption status
              </span>
            </div>
          )}

          <div className="flex items-center gap-3 font-mono text-[11px] text-slate-300 tabular-nums">
            <span className="flex items-center gap-1">
              <AlertTriangle className="w-3 h-3 text-amber-400" />
              {activeAlerts.length} active alert{activeAlerts.length === 1 ? '' : 's'}
            </span>
            {autoResolvedAlerts.length > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-emerald-300">
                  {autoResolvedAlerts.length} auto-resolved
                </span>
              </>
            )}
          </div>
        </div>
      </div>

      {/* 6-Region Corridor Heat Matrix */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
        {REGION_META.map((reg) => {
          const data = regionalHeat[reg.key];
          const barPct =
            data.activeCount === 0
              ? 8
              : Math.min(100, Math.max(25, data.activeCount * 30 + (SEVERITY_RANK[data.maxSeverity] - 1) * 20));
          const colorClass =
            data.maxSeverity === 'CRITICAL'
              ? 'bg-red-500'
              : data.maxSeverity === 'HIGH'
              ? 'bg-amber-500'
              : data.maxSeverity === 'MEDIUM'
              ? 'bg-sky-400'
              : 'bg-emerald-500/50';
          const statusColor =
            data.activeCount === 0
              ? 'text-emerald-300'
              : data.maxSeverity === 'CRITICAL'
              ? 'text-red-300'
              : data.maxSeverity === 'HIGH'
              ? 'text-amber-300'
              : 'text-sky-300';

          return (
            <div
              key={reg.key}
              className="rounded-lg border border-slate-800 bg-[#09101b] p-2.5 space-y-1.5"
            >
              <div className="text-[11px] text-slate-300 truncate font-medium" title={reg.label}>
                {reg.label}
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <span className={`text-[11px] font-mono font-semibold whitespace-nowrap ${statusColor}`}>
                  {data.activeCount === 0 ? 'NORMAL' : data.maxSeverity}
                </span>
                <span className="font-mono text-[11px] text-slate-400 tabular-nums whitespace-nowrap">
                  {data.activeCount} {data.activeCount === 1 ? 'alert' : 'alerts'}
                </span>
              </div>
              <div className="h-1 rounded-full bg-slate-800 overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-500 ${colorClass}`}
                  style={{ width: `${barPct}%` }}
                />
              </div>
              <div className="font-mono text-[10px] text-slate-400 tabular-nums truncate">
                {data.flightsImpacted > 0
                  ? `${data.flightsImpacted.toLocaleString()} flights`
                  : data.activeCount > 0
                  ? 'Pending verification'
                  : 'Clear flow'}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
