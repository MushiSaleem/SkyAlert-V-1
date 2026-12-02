import type {
  AlertSeverity,
  IngestedNewsItem,
  WallboardAirportInfo,
  WallboardIncident,
  WallboardVerificationState,
} from '../types/alert.ts';

interface AirportDirectoryEntry {
  name: string;
  city: string;
  country: string;
  region: string;
}

export const AIRPORT_DIRECTORY: Record<string, AirportDirectoryEntry> = {
  // North America
  ANC: { name: 'Ted Stevens Anchorage International Airport', city: 'Anchorage', country: 'United States', region: 'North America' },
  ATL: { name: 'Hartsfield-Jackson Atlanta International Airport', city: 'Atlanta', country: 'United States', region: 'North America' },
  BOS: { name: 'Boston Logan International Airport', city: 'Boston', country: 'United States', region: 'North America' },
  BWI: { name: 'Baltimore/Washington International Airport', city: 'Baltimore', country: 'United States', region: 'North America' },
  CLT: { name: 'Charlotte Douglas International Airport', city: 'Charlotte', country: 'United States', region: 'North America' },
  DCA: { name: 'Ronald Reagan Washington National Airport', city: 'Washington, D.C.', country: 'United States', region: 'North America' },
  DEN: { name: 'Denver International Airport', city: 'Denver', country: 'United States', region: 'North America' },
  DFW: { name: 'Dallas/Fort Worth International Airport', city: 'Dallas/Ft Worth', country: 'United States', region: 'North America' },
  DTW: { name: 'Detroit Metropolitan Wayne County Airport', city: 'Detroit', country: 'United States', region: 'North America' },
  EWR: { name: 'Newark Liberty International Airport', city: 'Newark', country: 'United States', region: 'North America' },
  HNL: { name: 'Daniel K. Inouye International Airport', city: 'Honolulu', country: 'United States', region: 'North America' },
  IAD: { name: 'Washington Dulles International Airport', city: 'Washington, D.C.', country: 'United States', region: 'North America' },
  IAH: { name: 'George Bush Intercontinental Airport', city: 'Houston', country: 'United States', region: 'North America' },
  JFK: { name: 'John F. Kennedy International Airport', city: 'New York', country: 'United States', region: 'North America' },
  LAS: { name: 'Harry Reid International Airport', city: 'Las Vegas', country: 'United States', region: 'North America' },
  LAX: { name: 'Los Angeles International Airport', city: 'Los Angeles', country: 'United States', region: 'North America' },
  LGA: { name: 'LaGuardia Airport', city: 'New York', country: 'United States', region: 'North America' },
  MCO: { name: 'Orlando International Airport', city: 'Orlando', country: 'United States', region: 'North America' },
  MIA: { name: 'Miami International Airport', city: 'Miami', country: 'United States', region: 'North America' },
  MSP: { name: 'Minneapolis-Saint Paul International Airport', city: 'Minneapolis', country: 'United States', region: 'North America' },
  ORD: { name: "Chicago O'Hare International Airport", city: 'Chicago', country: 'United States', region: 'North America' },
  PDX: { name: 'Portland International Airport', city: 'Portland', country: 'United States', region: 'North America' },
  PHL: { name: 'Philadelphia International Airport', city: 'Philadelphia', country: 'United States', region: 'North America' },
  PHX: { name: 'Phoenix Sky Harbor International Airport', city: 'Phoenix', country: 'United States', region: 'North America' },
  SAN: { name: 'San Diego International Airport', city: 'San Diego', country: 'United States', region: 'North America' },
  SEA: { name: 'Seattle-Tacoma International Airport', city: 'Seattle', country: 'United States', region: 'North America' },
  SFO: { name: 'San Francisco International Airport', city: 'San Francisco', country: 'United States', region: 'North America' },
  SLC: { name: 'Salt Lake City International Airport', city: 'Salt Lake City', country: 'United States', region: 'North America' },
  SNA: { name: 'John Wayne Airport', city: 'Orange County', country: 'United States', region: 'North America' },
  TPA: { name: 'Tampa International Airport', city: 'Tampa', country: 'United States', region: 'North America' },
  YUL: { name: 'Montréal-Trudeau International Airport', city: 'Montreal', country: 'Canada', region: 'North America' },
  YVR: { name: 'Vancouver International Airport', city: 'Vancouver', country: 'Canada', region: 'North America' },
  YYC: { name: 'Calgary International Airport', city: 'Calgary', country: 'Canada', region: 'North America' },
  YYZ: { name: 'Toronto Pearson International Airport', city: 'Toronto', country: 'Canada', region: 'North America' },

  // Europe & North Atlantic
  AMS: { name: 'Amsterdam Airport Schiphol', city: 'Amsterdam', country: 'Netherlands', region: 'Europe & N. Atlantic' },
  ARN: { name: 'Stockholm Arlanda Airport', city: 'Stockholm', country: 'Sweden', region: 'Europe & N. Atlantic' },
  ATH: { name: 'Athens International Airport', city: 'Athens', country: 'Greece', region: 'Europe & N. Atlantic' },
  BCN: { name: 'Josep Tarradellas Barcelona-El Prat Airport', city: 'Barcelona', country: 'Spain', region: 'Europe & N. Atlantic' },
  BER: { name: 'Berlin Brandenburg Airport', city: 'Berlin', country: 'Germany', region: 'Europe & N. Atlantic' },
  BRU: { name: 'Brussels Airport', city: 'Brussels', country: 'Belgium', region: 'Europe & N. Atlantic' },
  CDG: { name: 'Paris Charles de Gaulle Airport', city: 'Paris', country: 'France', region: 'Europe & N. Atlantic' },
  CPH: { name: 'Copenhagen Airport', city: 'Copenhagen', country: 'Denmark', region: 'Europe & N. Atlantic' },
  CRL: { name: 'Brussels South Charleroi Airport', city: 'Charleroi', country: 'Belgium', region: 'Europe & N. Atlantic' },
  DUB: { name: 'Dublin Airport', city: 'Dublin', country: 'Ireland', region: 'Europe & N. Atlantic' },
  DUS: { name: 'Düsseldorf Airport', city: 'Düsseldorf', country: 'Germany', region: 'Europe & N. Atlantic' },
  EDI: { name: 'Edinburgh Airport', city: 'Edinburgh', country: 'United Kingdom', region: 'Europe & N. Atlantic' },
  FCO: { name: 'Leonardo da Vinci-Fiumicino Airport', city: 'Rome', country: 'Italy', region: 'Europe & N. Atlantic' },
  FRA: { name: 'Frankfurt Airport', city: 'Frankfurt', country: 'Germany', region: 'Europe & N. Atlantic' },
  GLA: { name: 'Glasgow Airport', city: 'Glasgow', country: 'United Kingdom', region: 'Europe & N. Atlantic' },
  GVA: { name: 'Geneva Airport', city: 'Geneva', country: 'Switzerland', region: 'Europe & N. Atlantic' },
  HAM: { name: 'Hamburg Airport', city: 'Hamburg', country: 'Germany', region: 'Europe & N. Atlantic' },
  HEL: { name: 'Helsinki-Vantaa Airport', city: 'Helsinki', country: 'Finland', region: 'Europe & N. Atlantic' },
  IST: { name: 'Istanbul Airport', city: 'Istanbul', country: 'Türkiye', region: 'Europe & N. Atlantic' },
  KEF: { name: 'Keflavík International Airport', city: 'Reykjavik', country: 'Iceland', region: 'Europe & N. Atlantic' },
  LGG: { name: 'Liège Airport', city: 'Liège', country: 'Belgium', region: 'Europe & N. Atlantic' },
  LGW: { name: 'London Gatwick Airport', city: 'London', country: 'United Kingdom', region: 'Europe & N. Atlantic' },
  LHR: { name: 'London Heathrow Airport', city: 'London', country: 'United Kingdom', region: 'Europe & N. Atlantic' },
  LIN: { name: 'Milan Linate Airport', city: 'Milan', country: 'Italy', region: 'Europe & N. Atlantic' },
  LIS: { name: 'Humberto Delgado Airport', city: 'Lisbon', country: 'Portugal', region: 'Europe & N. Atlantic' },
  MAD: { name: 'Adolfo Suárez Madrid-Barajas Airport', city: 'Madrid', country: 'Spain', region: 'Europe & N. Atlantic' },
  MAN: { name: 'Manchester Airport', city: 'Manchester', country: 'United Kingdom', region: 'Europe & N. Atlantic' },
  MUC: { name: 'Munich Airport', city: 'Munich', country: 'Germany', region: 'Europe & N. Atlantic' },
  MXP: { name: 'Milan Malpensa Airport', city: 'Milan', country: 'Italy', region: 'Europe & N. Atlantic' },
  NCE: { name: 'Nice Côte d’Azur Airport', city: 'Nice', country: 'France', region: 'Europe & N. Atlantic' },
  ORY: { name: 'Paris Orly Airport', city: 'Paris', country: 'France', region: 'Europe & N. Atlantic' },
  OSL: { name: 'Oslo Airport', city: 'Oslo', country: 'Norway', region: 'Europe & N. Atlantic' },
  PRG: { name: 'Václav Havel Airport Prague', city: 'Prague', country: 'Czechia', region: 'Europe & N. Atlantic' },
  STN: { name: 'London Stansted Airport', city: 'London', country: 'United Kingdom', region: 'Europe & N. Atlantic' },
  VIE: { name: 'Vienna International Airport', city: 'Vienna', country: 'Austria', region: 'Europe & N. Atlantic' },
  WAW: { name: 'Warsaw Chopin Airport', city: 'Warsaw', country: 'Poland', region: 'Europe & N. Atlantic' },
  ZRH: { name: 'Zurich Airport', city: 'Zurich', country: 'Switzerland', region: 'Europe & N. Atlantic' },

  // Middle East & Africa
  AMM: { name: 'Queen Alia International Airport', city: 'Amman', country: 'Jordan', region: 'Middle East & Gulf' },
  AUH: { name: 'Zayed International Airport', city: 'Abu Dhabi', country: 'United Arab Emirates', region: 'Middle East & Gulf' },
  CAI: { name: 'Cairo International Airport', city: 'Cairo', country: 'Egypt', region: 'Latin America & Africa' },
  CPT: { name: 'Cape Town International Airport', city: 'Cape Town', country: 'South Africa', region: 'Latin America & Africa' },
  DOH: { name: 'Hamad International Airport', city: 'Doha', country: 'Qatar', region: 'Middle East & Gulf' },
  DXB: { name: 'Dubai International Airport', city: 'Dubai', country: 'United Arab Emirates', region: 'Middle East & Gulf' },
  JED: { name: 'King Abdulaziz International Airport', city: 'Jeddah', country: 'Saudi Arabia', region: 'Middle East & Gulf' },
  JNB: { name: 'O. R. Tambo International Airport', city: 'Johannesburg', country: 'South Africa', region: 'Latin America & Africa' },
  RUH: { name: 'King Khalid International Airport', city: 'Riyadh', country: 'Saudi Arabia', region: 'Middle East & Gulf' },
  TLV: { name: 'Ben Gurion Airport', city: 'Tel Aviv', country: 'Israel', region: 'Middle East & Gulf' },

  // East Asia & Japan
  CTS: { name: 'New Chitose Airport', city: 'Sapporo', country: 'Japan', region: 'East Asia & Japan' },
  FUK: { name: 'Fukuoka Airport', city: 'Fukuoka', country: 'Japan', region: 'East Asia & Japan' },
  GMP: { name: 'Gimpo International Airport', city: 'Seoul', country: 'South Korea', region: 'East Asia & Japan' },
  HKG: { name: 'Hong Kong International Airport', city: 'Hong Kong', country: 'Hong Kong SAR', region: 'East Asia & Japan' },
  HND: { name: 'Tokyo Haneda Airport', city: 'Tokyo', country: 'Japan', region: 'East Asia & Japan' },
  ICN: { name: 'Incheon International Airport', city: 'Seoul', country: 'South Korea', region: 'East Asia & Japan' },
  ITM: { name: 'Osaka Itami Airport', city: 'Osaka', country: 'Japan', region: 'East Asia & Japan' },
  KHH: { name: 'Kaohsiung International Airport', city: 'Kaohsiung', country: 'Taiwan', region: 'East Asia & Japan' },
  KIJ: { name: 'Niigata Airport', city: 'Niigata', country: 'Japan', region: 'East Asia & Japan' },
  KIX: { name: 'Kansai International Airport', city: 'Osaka', country: 'Japan', region: 'East Asia & Japan' },
  NGO: { name: 'Chubu Centrair International Airport', city: 'Nagoya', country: 'Japan', region: 'East Asia & Japan' },
  NRT: { name: 'Narita International Airport', city: 'Tokyo', country: 'Japan', region: 'East Asia & Japan' },
  OKA: { name: 'Naha Airport', city: 'Okinawa', country: 'Japan', region: 'East Asia & Japan' },
  PEK: { name: 'Beijing Capital International Airport', city: 'Beijing', country: 'China', region: 'East Asia & Japan' },
  PKX: { name: 'Beijing Daxing International Airport', city: 'Beijing', country: 'China', region: 'East Asia & Japan' },
  PVG: { name: 'Shanghai Pudong International Airport', city: 'Shanghai', country: 'China', region: 'East Asia & Japan' },
  CAN: { name: 'Guangzhou Baiyun International Airport', city: 'Guangzhou', country: 'China', region: 'East Asia & Japan' },
  SDJ: { name: 'Sendai Airport', city: 'Sendai', country: 'Japan', region: 'East Asia & Japan' },
  TPE: { name: 'Taoyuan International Airport', city: 'Taipei', country: 'Taiwan', region: 'East Asia & Japan' },

  // South / Southeast Asia & Pacific
  AKL: { name: 'Auckland Airport', city: 'Auckland', country: 'New Zealand', region: 'SE Asia & Pacific' },
  BKK: { name: 'Suvarnabhumi Airport', city: 'Bangkok', country: 'Thailand', region: 'SE Asia & Pacific' },
  BLR: { name: 'Kempegowda International Airport', city: 'Bengaluru', country: 'India', region: 'SE Asia & Pacific' },
  BNE: { name: 'Brisbane Airport', city: 'Brisbane', country: 'Australia', region: 'SE Asia & Pacific' },
  BOM: { name: 'Chhatrapati Shivaji Maharaj International Airport', city: 'Mumbai', country: 'India', region: 'SE Asia & Pacific' },
  CGK: { name: 'Soekarno-Hatta International Airport', city: 'Jakarta', country: 'Indonesia', region: 'SE Asia & Pacific' },
  DEL: { name: 'Indira Gandhi International Airport', city: 'New Delhi', country: 'India', region: 'SE Asia & Pacific' },
  DPS: { name: 'Ngurah Rai International Airport', city: 'Denpasar', country: 'Indonesia', region: 'SE Asia & Pacific' },
  HAN: { name: 'Noi Bai International Airport', city: 'Hanoi', country: 'Vietnam', region: 'SE Asia & Pacific' },
  HIR: { name: 'Honiara International Airport', city: 'Honiara', country: 'Solomon Islands', region: 'SE Asia & Pacific' },
  KUL: { name: 'Kuala Lumpur International Airport', city: 'Kuala Lumpur', country: 'Malaysia', region: 'SE Asia & Pacific' },
  MEL: { name: 'Melbourne Airport', city: 'Melbourne', country: 'Australia', region: 'SE Asia & Pacific' },
  MNL: { name: 'Ninoy Aquino International Airport', city: 'Manila', country: 'Philippines', region: 'SE Asia & Pacific' },
  NAN: { name: 'Nadi International Airport', city: 'Nadi', country: 'Fiji', region: 'SE Asia & Pacific' },
  PER: { name: 'Perth Airport', city: 'Perth', country: 'Australia', region: 'SE Asia & Pacific' },
  POM: { name: 'Jacksons International Airport', city: 'Port Moresby', country: 'Papua New Guinea', region: 'SE Asia & Pacific' },
  SGN: { name: 'Tan Son Nhat International Airport', city: 'Ho Chi Minh City', country: 'Vietnam', region: 'SE Asia & Pacific' },
  SIN: { name: 'Singapore Changi Airport', city: 'Singapore', country: 'Singapore', region: 'SE Asia & Pacific' },
  SYD: { name: 'Sydney Kingsford Smith Airport', city: 'Sydney', country: 'Australia', region: 'SE Asia & Pacific' },

  // Latin America
  BOG: { name: 'El Dorado International Airport', city: 'Bogotá', country: 'Colombia', region: 'Latin America & Africa' },
  EZE: { name: 'Ministro Pistarini International Airport', city: 'Buenos Aires', country: 'Argentina', region: 'Latin America & Africa' },
  GIG: { name: 'Rio de Janeiro/Galeão International Airport', city: 'Rio de Janeiro', country: 'Brazil', region: 'Latin America & Africa' },
  GRU: { name: 'São Paulo/Guarulhos International Airport', city: 'São Paulo', country: 'Brazil', region: 'Latin America & Africa' },
  LIM: { name: 'Jorge Chávez International Airport', city: 'Lima', country: 'Peru', region: 'Latin America & Africa' },
  MEX: { name: 'Mexico City International Airport', city: 'Mexico City', country: 'Mexico', region: 'Latin America & Africa' },
  SCL: { name: 'Arturo Merino Benítez International Airport', city: 'Santiago', country: 'Chile', region: 'Latin America & Africa' },
};

const KNOWN_AIRLINE_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: 'Delta Air Lines', pattern: /\bdelta air lines\b|\bdelta\b/i },
  { name: 'United Airlines', pattern: /\bunited airlines\b/i },
  { name: 'American Airlines', pattern: /\bamerican airlines\b/i },
  { name: 'Southwest Airlines', pattern: /\bsouthwest airlines\b/i },
  { name: 'JetBlue', pattern: /\bjetblue\b/i },
  { name: 'Alaska Airlines', pattern: /\balaska airlines\b/i },
  { name: 'Air Canada', pattern: /\bair canada\b/i },
  { name: 'British Airways', pattern: /\bbritish airways\b/i },
  { name: 'Lufthansa', pattern: /\blufthansa\b/i },
  { name: 'Air France', pattern: /\bair france\b/i },
  { name: 'KLM', pattern: /\bklm\b/i },
  { name: 'Ryanair', pattern: /\bryanair\b/i },
  { name: 'easyJet', pattern: /\beasyjet\b/i },
  { name: 'Virgin Atlantic', pattern: /\bvirgin atlantic\b/i },
  { name: 'Iberia', pattern: /\biberia\b/i },
  { name: 'SWISS', pattern: /\bswiss international\b/i },
  { name: 'Turkish Airlines', pattern: /\bturkish airlines\b/i },
  { name: 'Emirates', pattern: /\bemirates\b/i },
  { name: 'Qatar Airways', pattern: /\bqatar airways\b/i },
  { name: 'Etihad Airways', pattern: /\betihad\b/i },
  { name: 'Singapore Airlines', pattern: /\bsingapore airlines\b/i },
  { name: 'Cathay Pacific', pattern: /\bcathay pacific\b/i },
  { name: 'All Nippon Airways (ANA)', pattern: /\ball nippon\b|\bana\b/i },
  { name: 'Japan Airlines (JAL)', pattern: /\bjapan airlines\b|\bjal\b/i },
  { name: 'Korean Air', pattern: /\bkorean air\b/i },
  { name: 'Qantas', pattern: /\bqantas\b/i },
  { name: 'Air India', pattern: /\bair india\b/i },
  { name: 'LATAM', pattern: /\blatam\b/i },
  { name: 'Aeroméxico', pattern: /\baeromexico\b|\baeroméxico\b/i },
  { name: 'Scandinavian Airlines (SAS)', pattern: /\bscandinavian airlines\b/i },
];

export function resolveAirportInfo(rawCode: string): WallboardAirportInfo {
  const code = rawCode.trim().toUpperCase();
  const entry = AIRPORT_DIRECTORY[code];
  if (!entry) {
    return {
      code,
      name: `Airport ${code}`,
      city: 'Not yet verified',
      country: 'Not yet verified',
      region: 'Global',
    };
  }
  return {
    code,
    name: entry.name,
    city: entry.city,
    country: entry.country,
    region: entry.region,
  };
}

export function extractAffectedAirlines(item: Pick<IngestedNewsItem, 'headline' | 'summary' | 'source' | 'verifiedBy'>): string[] {
  const haystack = [
    item.headline || '',
    item.summary || '',
    item.source || '',
    ...(item.verifiedBy || []),
  ].join(' ');

  const found: string[] = [];
  for (const airline of KNOWN_AIRLINE_PATTERNS) {
    if (airline.pattern.test(haystack) && !found.includes(airline.name)) {
      found.push(airline.name);
    }
  }
  return found;
}

export function formatDisruptionType(category: IngestedNewsItem['sourceCategory']): string {
  switch (category) {
    case 'VOLCANO_VAAC':
      return 'Volcanic Ash / Airspace Hazard';
    case 'METEOROLOGY':
      return 'Severe Weather / Storm';
    case 'INFRASTRUCTURE':
      return 'Aviation Infrastructure / IT Outage';
    case 'NOTAM':
      return 'Airspace / NOTAM Restriction';
    case 'EARTHQUAKE_SEISMIC':
      return 'Seismic / Runway Inspection';
    case 'IATA_AIRLINE_OPS':
      return 'Airline & Corridor Operations';
    case 'NEWS_WIRE':
    default:
      return 'Aviation Operations Report';
  }
}

export function deriveVerificationState(item: Pick<IngestedNewsItem, 'status' | 'verificationStatus' | 'isManualEntry'>): {
  verificationState: WallboardVerificationState;
  verificationConfidence: string;
} {
  if (item.status === 'RESOLVED') {
    return {
      verificationState: 'RESOLVED',
      verificationConfidence: 'Resolved / Operations Normalized',
    };
  }

  if (item.isManualEntry || item.verificationStatus === 'MANUAL_UNVERIFIED') {
    return {
      verificationState: 'UNDER_VERIFICATION',
      verificationConfidence: 'Under Verification (Manual Report)',
    };
  }

  if (item.verificationStatus === 'CROSS_VERIFIED') {
    return {
      verificationState: 'CONFIRMED',
      verificationConfidence: 'Confirmed · Cross-Verified Multi-Source',
    };
  }

  if (item.verificationStatus === 'MULTI_WIRE_CONFIRMED') {
    return {
      verificationState: 'CONFIRMED',
      verificationConfidence: 'Confirmed · Multi-Wire Corroborated',
    };
  }

  if (item.verificationStatus === 'OFFICIAL_PRIMARY') {
    return {
      verificationState: 'CONFIRMED',
      verificationConfidence: 'Confirmed · Official Authority Feed',
    };
  }

  return {
    verificationState: 'REPORTED',
    verificationConfidence: 'Reported · Single Feed (Unverified)',
  };
}

export function formatDelayCancellationSummary(
  item: Pick<IngestedNewsItem, 'telemetrySource' | 'estimatedDelayedFlights' | 'estimatedCancelledFlights' | 'avgDelayMinutes'>
): {
  verified: boolean;
  text: string;
  delayed: number | null;
  cancelled: number | null;
  avgDelayMinutes: number | null;
} {
  const telemetry = item.telemetrySource;
  if (telemetry === 'FLIGHTAWARE_LIVE') {
    const delayed = item.estimatedDelayedFlights;
    const cancelled = item.estimatedCancelledFlights;
    const avg = item.avgDelayMinutes;
    const parts: string[] = [];
    if (typeof delayed === 'number' && delayed > 0) parts.push(`${delayed.toLocaleString()} delayed`);
    if (typeof cancelled === 'number' && cancelled > 0) parts.push(`${cancelled.toLocaleString()} cancelled`);
    if (typeof avg === 'number' && avg > 0) parts.push(`+${avg} min avg`);
    if (parts.length === 0) {
      return {
        verified: false,
        text: 'Not yet verified',
        delayed: null,
        cancelled: null,
        avgDelayMinutes: null,
      };
    }
    return {
      verified: true,
      text: `${parts.join(' · ')} (Verified Live Telemetry)`,
      delayed: delayed > 0 ? delayed : null,
      cancelled: cancelled > 0 ? cancelled : null,
      avgDelayMinutes: avg > 0 ? avg : null,
    };
  }

  if (telemetry === 'HEADLINE_REPORTED') {
    const delayed = item.estimatedDelayedFlights;
    const cancelled = item.estimatedCancelledFlights;
    const avg = item.avgDelayMinutes;
    const parts: string[] = [];
    if (typeof delayed === 'number' && delayed > 0) parts.push(`~${delayed.toLocaleString()} delayed`);
    if (typeof cancelled === 'number' && cancelled > 0) parts.push(`~${cancelled.toLocaleString()} cancelled`);
    if (typeof avg === 'number' && avg > 0) parts.push(`+${avg} min avg`);
    if (parts.length > 0) {
      return {
        verified: false,
        text: `Reported: ${parts.join(' · ')}`,
        delayed: delayed > 0 ? delayed : null,
        cancelled: cancelled > 0 ? cancelled : null,
        avgDelayMinutes: avg > 0 ? avg : null,
      };
    }
  }

  return {
    verified: false,
    text: 'Not yet verified',
    delayed: null,
    cancelled: null,
    avgDelayMinutes: null,
  };
}

export function projectWallboardIncident(item: IngestedNewsItem): WallboardIncident {
  const airports = Array.isArray(item.impactedAirports)
    ? item.impactedAirports.filter((c) => typeof c === 'string' && c.trim().length > 0).map(resolveAirportInfo)
    : [];
  const { verificationState, verificationConfidence } = deriveVerificationState(item);
  const delayInfo = formatDelayCancellationSummary(item);
  const airlines = extractAffectedAirlines(item);

  const lastVerifiedAt =
    verificationState === 'CONFIRMED' || verificationState === 'RESOLVED'
      ? item.resolvedAt || item.lastVerifiedAt || item.ingestedAt
      : null;

  return {
    id: item.id,
    headline: item.headline,
    summary: item.summary,
    disruptionType: formatDisruptionType(item.sourceCategory),
    sourceCategory: item.sourceCategory,
    severity: item.severity,
    incidentStatus: item.status === 'RESOLVED' ? 'RESOLVED' : 'ACTIVE',
    verificationState,
    verificationConfidence,
    primaryAirport: airports[0] || null,
    affectedAirports: airports,
    affectedAirlines: airlines,
    impactedFIRs: Array.isArray(item.impactedFIRs) ? item.impactedFIRs : [],
    primaryCorridors: Array.isArray(item.primaryCorridors) ? item.primaryCorridors : [],
    delayCancellationSummary: delayInfo.text,
    delayCancellationVerified: delayInfo.verified,
    estimatedDelayedFlights: delayInfo.delayed,
    estimatedCancelledFlights: delayInfo.cancelled,
    avgDelayMinutes: delayInfo.avgDelayMinutes,
    telemetrySource: item.telemetrySource || 'UNVERIFIED',
    sourceAttribution: item.source,
    verifiedBy: Array.isArray(item.verifiedBy) ? item.verifiedBy : [],
    lastVerifiedAt,
    reportedAt: item.ingestedAt || item.publishedAt,
    resolvedAt: item.resolvedAt || null,
    notamCode: item.notamCode || null,
    recommendedAction: item.recommendedAction || null,
  };
}

const SEVERITY_ORDER: Record<AlertSeverity, number> = {
  CRITICAL: 4,
  HIGH: 3,
  MEDIUM: 2,
  LOW: 1,
};

const VERIFICATION_ORDER: Record<WallboardVerificationState, number> = {
  CONFIRMED: 3,
  REPORTED: 2,
  UNDER_VERIFICATION: 1,
  RESOLVED: 0,
};

export function sortManagementAttentionIncidents(incidents: WallboardIncident[]): WallboardIncident[] {
  return incidents
    .filter((inc) => inc.incidentStatus === 'ACTIVE')
    .slice()
    .sort((a, b) => {
      const sevDiff = SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity];
      if (sevDiff !== 0) return sevDiff;

      const verDiff = VERIFICATION_ORDER[b.verificationState] - VERIFICATION_ORDER[a.verificationState];
      if (verDiff !== 0) return verDiff;

      const aVerifiedFlights = a.delayCancellationVerified
        ? (a.estimatedDelayedFlights || 0) + (a.estimatedCancelledFlights || 0)
        : 0;
      const bVerifiedFlights = b.delayCancellationVerified
        ? (b.estimatedDelayedFlights || 0) + (b.estimatedCancelledFlights || 0)
        : 0;
      if (bVerifiedFlights !== aVerifiedFlights) return bVerifiedFlights - aVerifiedFlights;

      return Date.parse(b.lastVerifiedAt || b.reportedAt) - Date.parse(a.lastVerifiedAt || a.reportedAt);
    });
}

export function computeWallboardOverview(incidents: WallboardIncident[]): {
  activeCount: number;
  criticalCount: number;
  highCount: number;
  mediumCount: number;
  resolvedCount: number;
  affectedAirportCodes: string[];
  affectedAirlines: string[];
} {
  const active = incidents.filter((i) => i.incidentStatus === 'ACTIVE');
  const resolved = incidents.filter((i) => i.incidentStatus === 'RESOLVED');
  const airportSet = new Set<string>();
  const airlineSet = new Set<string>();

  for (const inc of active) {
    for (const ap of inc.affectedAirports) {
      airportSet.add(ap.code);
    }
    for (const airline of inc.affectedAirlines) {
      airlineSet.add(airline);
    }
  }

  return {
    activeCount: active.length,
    criticalCount: active.filter((i) => i.severity === 'CRITICAL').length,
    highCount: active.filter((i) => i.severity === 'HIGH').length,
    mediumCount: active.filter((i) => i.severity === 'MEDIUM').length,
    resolvedCount: resolved.length,
    affectedAirportCodes: Array.from(airportSet),
    affectedAirlines: Array.from(airlineSet),
  };
}

export function isWallboardDataStale(
  lastSuccessfulRefreshAt: string | null,
  pollingIntervalSeconds: number,
  nowMs: number = Date.now()
): boolean {
  if (!lastSuccessfulRefreshAt) return true;
  const parsed = Date.parse(lastSuccessfulRefreshAt);
  if (Number.isNaN(parsed)) return true;
  const staleThresholdMs = Math.max(120_000, pollingIntervalSeconds * 4 * 1000);
  return nowMs - parsed > staleThresholdMs;
}
